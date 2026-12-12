import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url)
const plans = ['save', 'delete'].flatMap(action =>
  ['EIO', 'EACCES', 'parse'].flatMap(fault => ['once', 'persistent'].map(duration => ({ action, fault, duration }))))
const highlights = [{ page: 1, text: '保留原文', note: '保留附带笔记', color: 'yellow' }]
const annotation = (id, note = '原笔记') => ({ id, paragraphKey: 'p1', quote: '原文', page: 1, note })
const notes = { highlights, annotations: [annotation('old')], custom: { keep: '保留扩展字段' } }
const bytes = JSON.stringify(notes, null, 3) + '\n  '

export async function checkAnnotationMirrorConsistency(test) {
  let sqlite = false
  try { sqlite = typeof (await import('node:sqlite')).DatabaseSync === 'function' } catch { /* Node 20 */ }
  for (const engine of ['sqlite', 'json']) {
    if (engine === 'sqlite' && !sqlite) { console.log('SKIP annotation mirror SQLite: node:sqlite unavailable'); continue }
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-ann-mirror-'))
    try {
      for (const phase of ['warm', 'cold']) {
        await test(`${engine} annotation mirror ${phase}: failures preserve bytes and committed DB; retry repairs mirror`, () => {
          const result = spawnSync(process.execPath, [self, phase], {
            env: { ...process.env, DSH_PAPER_WORKBENCH_DATA: root, PB_DB_ENGINE: engine,
              PB_DB_PATH: path.join(root, engine === 'json' ? 'workbench.json' : 'workbench.db') },
            encoding: 'utf8', timeout: 30000, windowsHide: true,
          })
          assert.equal(result.status, 0, `${result.error || ''}\n${result.stdout}\n${result.stderr}`)
          console.log(result.stdout.trim())
        })
      }
    } finally { await fs.rm(root, { recursive: true, force: true }) }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  const store = await import('../../lib/store.js')
  const { createApi } = await import('../../lib/index.js')
  const api = createApi()
  const db = await store.getDbBackend()
  const phase = process.argv[2]
  let passed = 0, failed = 0
  const check = (name, run) => {
    try { run(); passed++ }
    catch (error) { failed++; console.error(`FAIL ${name}: ${error.stack}`) }
  }
  const equal = (name, actual, expected) => check(name, () => assert.deepEqual(actual, expected))
  const mutate = (id, action) => action === 'save'
    ? api['annotations.save']({ id, annotation: annotation('old', '新笔记') })
    : api['annotations.delete']({ id, annId: 'old' })
  const committed = rows => rows.map(({ id, note }) => ({ id, note }))
  const expected = action => action === 'save' ? [{ id: 'old', note: '新笔记' }] : []
  try {
    equal('actual backend', (await import('../../lib/db.js')).dbInfo().engine, process.env.PB_DB_ENGINE)
    if (phase === 'warm') {
      await store.addPaper({ id: 'neighbor', title: 'neighbor' })
      await fs.writeFile(store.paperFile('neighbor', 'notes.json'), bytes)
    }
    for (const { action, fault, duration } of plans) {
      const id = `${action}-${fault.toLowerCase()}-${duration}`
      const file = store.paperFile(id, 'notes.json')
      if (phase === 'warm') {
        await store.addPaper({ id, title: id })
        await fs.writeFile(file, bytes)
        await api['annotations.list']({ id }) // durable first migration, before the injected mirror failure
        const read = fs.readFile
        let hits = 0
        fs.readFile = async (target, ...args) => {
          if (String(target) === file && (duration === 'persistent' || !hits)) {
            hits++
            if (fault === 'parse') return '{invalid json'
            throw Object.assign(new Error(`fixture mirror ${fault}`), { code: fault })
          }
          return read(target, ...args)
        }
        try {
          for (let attempt = 0; attempt < (duration === 'persistent' ? 2 : 1); attempt++) {
            let error
            try { await mutate(id, action) } catch (caught) { error = caught }
            check(`${id} explicit committed partial result`, () => {
              assert.equal(error?.partial, true)
              assert.equal(error?.committed, true)
              assert.match(error.message, /已.*数据库.*镜像.*重试/)
              if (fault === 'parse') assert.ok(error.cause instanceof SyntaxError)
              else assert.equal(error.cause.code, fault)
            })
            equal(`${id} raw notes unchanged`, await read(file, 'utf8'), bytes)
            equal(`${id} DB really committed`, committed(await db.annList(id)), expected(action))
          }
        } finally { fs.readFile = read }
        equal(`${id} exact read attempts (no hidden fallback/retry)`, hits, duration === 'persistent' ? 2 : 1)
      } else {
        equal(`${id} cold raw notes unchanged`, await fs.readFile(file, 'utf8'), bytes)
        equal(`${id} cold DB committed`, committed((await api['annotations.list']({ id })).annotations), expected(action))
        await mutate(id, action) // deleting an already deleted ID must still repair the mirror
        const mirrored = JSON.parse(await fs.readFile(file, 'utf8'))
        equal(`${id} retry highlights`, mirrored.highlights, highlights)
        equal(`${id} retry custom notes`, mirrored.custom, notes.custom)
        equal(`${id} retry mirror matches DB`, mirrored.annotations, await db.annList(id))
      }
      equal(`${id} neighbor bytes`, await fs.readFile(store.paperFile('neighbor', 'notes.json'), 'utf8'), bytes)
    }
    if (phase === 'warm') {
      for (const action of ['save', 'delete']) {
        for (const fault of ['EIO', 'parse']) {
          const id = `warm-retry-${action}-${fault.toLowerCase()}`
          await store.addPaper({ id, title: id })
          const file = store.paperFile(id, 'notes.json')
          await fs.writeFile(file, bytes)
          await api['annotations.list']({ id })
          if (fault === 'parse') await fs.writeFile(file, '{actually broken json\n')
          const before = await fs.readFile(file, 'utf8')
          const read = fs.readFile
          fs.readFile = async (target, ...args) => {
            if (fault === 'EIO' && String(target) === file) throw Object.assign(new Error('warm read'), { code: 'EIO' })
            return read(target, ...args)
          }
          let error
          try { await mutate(id, action) } catch (caught) { error = caught }
          finally { fs.readFile = read }
          equal(`${id} explicit partial`, error?.committed, true)
          equal(`${id} actual bytes preserved`, await fs.readFile(file, 'utf8'), before)
          if (fault === 'parse') await fs.writeFile(file, bytes) // repair the actual malformed source
          await mutate(id, action)
          const mirrored = await store.readNotes(id)
          equal(`${id} same-PID retry highlights`, mirrored.highlights, highlights)
          equal(`${id} same-PID retry DB`, committed(mirrored.annotations), expected(action))
        }
        for (const initial of ['missing', 'empty', 'migrated', 'legacy']) {
          const id = `healthy-${action}-${initial}`
          await store.addPaper({ id, title: id })
          if (initial !== 'missing') await fs.writeFile(store.paperFile(id, 'notes.json'), initial === 'empty' ? '{}' : bytes)
          if (initial === 'migrated') await api['annotations.list']({ id })
          await mutate(id, action)
          equal(`${id} legal notes`, (await store.readNotes(id)).highlights, ['legacy', 'migrated'].includes(initial) ? highlights : [])
        }
      }
      for (const fault of ['EIO', 'parse']) {
        const id = `first-${fault.toLowerCase()}`
        await store.addPaper({ id, title: id })
        const file = store.paperFile(id, 'notes.json')
        await fs.writeFile(file, fault === 'parse' ? '{broken' : bytes)
        const before = await fs.readFile(file, 'utf8')
        const read = fs.readFile
        let error
        fs.readFile = async (target, ...args) => {
          if (fault === 'EIO' && String(target) === file) throw Object.assign(new Error('first read'), { code: 'EIO' })
          return read(target, ...args)
        }
        try { await mutate(id, 'save') } catch (caught) { error = caught }
        finally { fs.readFile = read }
        check(`${id} precommit error`, () => { assert.ok(error); assert.notEqual(error.committed, true) })
        equal(`${id} precommit bytes`, await fs.readFile(file, 'utf8'), before)
        equal(`${id} DB untouched`, await db.annList(id), [])
        await assert.rejects(fs.access(store.paperFile(id, 'annotations-db.json')), { code: 'ENOENT' })
        await fs.writeFile(file, bytes)
        await mutate(id, 'save')
        equal(`${id} healthy retry`, (await store.readNotes(id)).highlights, highlights)
      }
    }
  } finally { await store.closeDb() }
  console.log(`${process.env.PB_DB_ENGINE} ${phase}: PASS ${passed} / FAIL ${failed}`)
  if (failed) process.exitCode = 1
}
