import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url)
const cases = ['normal', 'write-once', 'write-always', 'rename-once', 'rename-always',
  'rollback-write', 'rollback-rename', 'journal-write', 'journal-rename', 'move-failure',
  'cleanup', 'cleanup-direct', 'interrupt-intent', 'interrupt-move', 'interrupt-rollback', 'interrupt-commit', 'purge-caller']

export async function checkTrashRestoreConsistency(test) {
  let sqliteAvailable = false
  try { sqliteAvailable = typeof (await import('node:sqlite')).DatabaseSync === 'function' }
  catch { /* Node 20 only provides the JSON fallback. */ }
  for (const engine of ['sqlite', 'json']) {
    if (engine === 'sqlite' && !sqliteAvailable) {
      console.log('SKIP trash restore sqlite: node:sqlite is unavailable; JSON cases still run')
      continue
    }
    for (const scenario of cases) {
      await test(`trash restore ${engine}/${scenario}: discovery, cold recovery and bytes`, async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-restore-'))
        try {
          const run = phase => spawnSync(process.execPath, [self, root, engine, scenario, phase], {
            env: { ...process.env, DSH_PAPER_WORKBENCH_DATA: root, PB_DB_ENGINE: engine },
            encoding: 'utf8', windowsHide: true, timeout: 30000,
          })
          const warm = run('warm')
          assert.equal(warm.status, scenario.startsWith('interrupt-') ? 77 : 0, warm.stdout + warm.stderr)
          if (scenario.startsWith('rollback-')) {
            const blocked = run('blocked')
            assert.equal(blocked.status, 0, blocked.stdout + blocked.stderr)
          }
          const cold = run('cold')
          assert.equal(cold.status, 0, cold.stdout + cold.stderr)
        } finally { await fs.rm(root, { recursive: true, force: true }) }
      })
    }
  }
}

async function worker(root, engine, scenario, phase) {
  const store = await import('../../lib/store.js')
  const { createApi } = await import('../../lib/index.js')
  const api = createApi()
  const id = 'restore-subject', neighbor = 'restore-neighbor'
  const journal = path.join(root, '.trash-restore.json')
  const snapshot = async dir => {
    const out = {}
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
      if (item.isDirectory()) {
        for (const [name, value] of Object.entries(await snapshot(path.join(dir, item.name)))) out[item.name + '/' + name] = value
      } else out[item.name] = createHash('sha256').update(await fs.readFile(path.join(dir, item.name))).digest('hex')
    }
    return out
  }
  const dbBytes = async () => {
    await store.closeDb()
    return createHash('sha256').update(await fs.readFile(path.join(root, engine === 'sqlite' ? 'workbench.db' : 'workbench.json'))).digest('hex')
  }
  try {
    const { dbInfo } = await import('../../lib/db.js')
    assert.equal(dbInfo().engine, engine, 'requested real local DB engine must be available')
    if (scenario === 'purge-caller') {
      const rag = await import('../../lib/rag.js')
      const tokens = { doc: 'OriginalPurgeBody7144', trans: 'OriginalPurgeTranslation7144', notes: 'OriginalPurgeNote7144' }
      const hits = async present => {
        for (const [scope, query] of Object.entries(tokens)) {
          const result = await api['library.search']({ query, scope })
          assert.equal(result.engine, engine === 'sqlite' ? 'fts5' : 'bm25')
          assert.equal(result.hits.some(hit => hit.paperId === id), present, `${scope}: live paper search isolation`)
        }
      }
      try {
        if (phase === 'warm') {
          await store.addPaper({ id, title: 'original paper' })
          await fs.writeFile(path.join(store.paperDir(id), 'paper.pdf'), Buffer.from([0, 255, 13, 10, 42]))
          await store.writeDoc(id, { paragraphs: [{ id: 'body', text: tokens.doc, page: 1 }] })
          await store.writeNotes(id, { highlights: [{ quote: 'original quote', note: tokens.notes }] })
          await store.writeTrans(id, { entries: { body: { zh: tokens.trans } } })
          await store.saveStudyNote(id, { id: 'original-note', markdown: tokens.notes })
          const original = await api['library.remove']({ id })
          await store.addPaper({ id, title: 'discarded paper' })
          const discarded = await api['library.remove']({ id })
          assert.notEqual(original.trashed, discarded.trashed)
          await store.addPaper({ id: neighbor, title: 'retained trash neighbor' })
          const retained = await api['library.remove']({ id: neighbor })
          await api['trash.restore']({ name: path.basename(original.trashed) })
          await hits(true)
          const saved = {
            files: await snapshot(store.paperDir(id)), db: await dbBytes(),
            index: await fs.readFile(store.INDEX_FILE, 'utf8'), retained: path.basename(retained.trashed),
            trans: await store.readTrans(id), notes: await store.readStudyNotes(id),
          }
          await api['trash.purge']({ name: path.basename(discarded.trashed) })
          await assert.rejects(fs.stat(discarded.trashed), { code: 'ENOENT' })
          await fs.writeFile(path.join(root, 'seed.json'), JSON.stringify(saved))
        }
        const saved = JSON.parse(await fs.readFile(path.join(root, 'seed.json'), 'utf8'))
        await hits(true)
        assert.deepEqual(await snapshot(store.paperDir(id)), saved.files)
        assert.deepEqual(await store.readTrans(id), saved.trans)
        assert.deepEqual(await store.readStudyNotes(id), saved.notes)
        assert.equal(await dbBytes(), saved.db)
        assert.equal(await fs.readFile(store.INDEX_FILE, 'utf8'), saved.index)
        assert.ok((await api['library.list']()).items.some(paper => paper.id === id))
        assert.deepEqual((await api['trash.list']()).items.map(item => item.name), [saved.retained])
        if (phase === 'cold') {
          // Store-only removal leaves a real stale search index for the purge caller to clean.
          const removed = await store.removePaper(id)
          await hits(true)
          await api['trash.purge']({ name: path.basename(removed.trashed) })
          await hits(false)
          assert.deepEqual((await api['library.list']()).items, [])
          assert.deepEqual(await store.readStudyNotes(id), [])
          assert.deepEqual((await store.readTrans(id)).entries, {})
          assert.deepEqual((await api['trash.list']()).items.map(item => item.name), [saved.retained])
        }
      } finally { rag.closeRagIndex() }
      return
    }
    if (phase === 'warm') {
      for (const paperId of [id, neighbor]) {
        await store.addPaper({ id: paperId, title: '保全 ' + paperId })
        await fs.mkdir(path.join(store.paperDir(paperId), 'files'))
        await fs.writeFile(path.join(store.paperDir(paperId), 'paper.pdf'), Buffer.from([0, 255, 10, 13, 42]))
        await fs.writeFile(path.join(store.paperDir(paperId), 'files', 'marker.txt'), '原始文件\r\n' + paperId)
        await store.writeNotes(paperId, { highlights: [{ quote: '保留原文', note: paperId }] })
        await store.writeTrans(paperId, { entries: { original: { zh: '译文 ' + paperId, model: 'fixture' } } })
        await store.saveStudyNote(paperId, { id: 'study-' + paperId, title: '研读', content: '完整笔记 ' + paperId })
        await store.readAnnotations(paperId)
      }
      const saved = {
        files: await snapshot(store.paperDir(id)), neighbor: await snapshot(store.paperDir(neighbor)),
        trans: await store.readTrans(id), notes: await store.readStudyNotes(id),
        neighborTrans: await store.readTrans(neighbor), neighborNotes: await store.readStudyNotes(neighbor),
        db: await dbBytes(),
      }
      const removed = await api['library.remove']({ id })
      saved.name = path.basename(removed.trashed)
      await fs.writeFile(path.join(root, 'seed.json'), JSON.stringify(saved))
      let conflict
      if (scenario === 'normal') {
        await fs.mkdir(store.paperDir(id))
        await fs.writeFile(path.join(store.paperDir(id), 'sentinel.txt'), 'keep conflict directory')
        await assert.rejects(api['trash.restore']({ name: saved.name }), /已存在/)
        assert.equal(await fs.readFile(path.join(store.paperDir(id), 'sentinel.txt'), 'utf8'), 'keep conflict directory')
        await store.addPaper({ id, title: 'different paper with same ID' })
        const indexBefore = await fs.readFile(store.INDEX_FILE, 'utf8')
        await assert.rejects(api['trash.restore']({ name: saved.name }), /同 id/)
        assert.equal(await fs.readFile(store.INDEX_FILE, 'utf8'), indexBefore)
        conflict = await api['library.remove']({ id })
      }
      const originals = { writeFile: fs.writeFile, rename: fs.rename, unlink: fs.unlink }
      let hits = 0, moved = false
      const queued = []
      fs.writeFile = async (file, ...args) => {
        const indexFault = String(file).startsWith(store.INDEX_FILE + '.tmp-') &&
          (scenario.startsWith('write-') || scenario === 'rollback-write' || scenario === 'interrupt-rollback')
        const journalFault = String(file).startsWith(journal + '.tmp-') && scenario === 'journal-write'
        if ((indexFault && (scenario !== 'write-once' || hits === 0)) || journalFault) {
          hits++
          if (indexFault) assert.equal(moved, true, 'index fault must be after the actual directory move')
          throw Object.assign(new Error('SYNTHETIC_RESTORE_ENOSPC'), { code: 'ENOSPC' })
        }
        return originals.writeFile(file, ...args)
      }
      fs.rename = async (from, to) => {
        if ((to === store.INDEX_FILE && (scenario.startsWith('rename-') || scenario === 'rollback-rename') &&
          (scenario !== 'rename-once' || hits === 0)) || (to === journal && scenario === 'journal-rename')) {
          hits++
          if (to === store.INDEX_FILE) assert.equal(moved, true)
          throw Object.assign(new Error('SYNTHETIC_RESTORE_EACCES'), { code: 'EACCES' })
        }
        if (from === store.paperDir(id) && to === removed.trashed && scenario.startsWith('rollback-')) {
          throw Object.assign(new Error('SYNTHETIC_ROLLBACK_EACCES'), { code: 'EACCES' })
        }
        if (from === removed.trashed && scenario === 'move-failure') {
          hits++
          throw Object.assign(new Error('SYNTHETIC_MOVE_EACCES'), { code: 'EACCES' })
        }
        const value = await originals.rename(from, to)
        if (from === removed.trashed && to === store.paperDir(id)) {
          moved = true
          if (scenario === 'normal') {
            const reload = await import('../../lib/store.js?trash-queue-reload')
            let completed = false
            queued.push(reload.addPaper({ id: 'restore-parallel', title: 'queued add' }).then(value => { completed = true; return value }))
            queued.push(reload.listPapers())
            await new Promise(resolve => setImmediate(resolve))
            assert.equal(completed, false, 'module reload shares the serial index queue')
          }
        }
        if ((to === journal && scenario === 'interrupt-intent') ||
          (from === removed.trashed && scenario === 'interrupt-move') ||
          (from === store.paperDir(id) && to === removed.trashed && scenario === 'interrupt-rollback') ||
          (to === store.INDEX_FILE && scenario === 'interrupt-commit')) process.exit(77)
        return value
      }
      fs.unlink = async file => {
        if (file === journal && scenario.startsWith('cleanup')) {
          hits++
          throw Object.assign(new Error('SYNTHETIC_CLEANUP_EACCES'), { code: 'EACCES' })
        }
        return originals.unlink(file)
      }
      try {
        if (scenario === 'normal') assert.deepEqual(await api['trash.restore']({ name: saved.name }), { id, restored: true })
        else {
          await assert.rejects(api['trash.restore']({ name: saved.name }), error => {
            if (scenario.startsWith('rollback-')) {
              assert.ok(error instanceof AggregateError)
              assert.match(error.message, /恢复|回滚/)
              assert.match(error.message, /restore-subject/)
              assert.match(error.errors[0].message, /SYNTHETIC_RESTORE_/)
              assert.equal(error.errors[1].cause?.message, 'SYNTHETIC_ROLLBACK_EACCES')
            } else if (scenario.startsWith('cleanup')) assert.equal(error.cause?.message, 'SYNTHETIC_CLEANUP_EACCES')
            else assert.match(error.message, /SYNTHETIC_(RESTORE|MOVE)_/)
            return true
          })
          assert.ok(hits > 0, 'exact operation fault must be hit')
        }
        // Query while persistent faults remain active. A recoverable transaction must remain visible.
        const trash = (await api['trash.list']()).items
        let library = []
        try { library = (await api['library.list']()).items }
        catch (error) {
          if (!scenario.startsWith('rollback-') && !scenario.startsWith('cleanup')) throw error
          assert.match(error.message, /恢复/)
        }
        assert.ok(trash.some(item => item.name === saved.name) || library.some(item => item.id === id),
          'retained paper must remain discoverable while the fault persists')
        if (scenario.startsWith('rollback-')) {
          await assert.rejects(api['trash.purge']({ name: saved.name }), /恢复|回滚/)
          assert.deepEqual(await snapshot(store.paperDir(id)), saved.files)
        }
      } finally { Object.assign(fs, originals) }
      if (scenario === 'normal') {
        const [added, listed] = await Promise.all(queued)
        assert.equal(added.meta.id, 'restore-parallel')
        assert.ok(listed.some(item => item.id === id))
        assert.ok(listed.some(item => item.id === 'restore-parallel'))
        // A rejected same-ID restore leaves an independent trash directory. Purging it
        // must not delete the successfully restored paper's translations or study notes.
        await api['trash.purge']({ name: path.basename(conflict.trashed) })
        assert.deepEqual(await store.readTrans(id), saved.trans)
        assert.deepEqual(await store.readStudyNotes(id), saved.notes)
      }
    } else if (phase === 'blocked') {
      const saved = JSON.parse(await fs.readFile(path.join(root, 'seed.json'), 'utf8'))
      const rename = fs.rename
      fs.rename = async (from, to) => {
        if (from === store.paperDir(id) && to === path.join(store.TRASH_DIR, saved.name)) {
          throw Object.assign(new Error('SYNTHETIC_COLD_ROLLBACK_EACCES'), { code: 'EACCES' })
        }
        return rename(from, to)
      }
      try {
        await assert.rejects(api['library.list'](), /恢复/)
        assert.ok((await api['trash.list']()).items.some(item => item.name === saved.name && item.pendingRestore))
        await assert.rejects(api['trash.restore']({ name: saved.name }), /恢复/)
        await assert.rejects(api['trash.purge']({ name: saved.name }), /恢复/)
        assert.deepEqual(await snapshot(store.paperDir(id)), saved.files)
        assert.deepEqual(await snapshot(store.paperDir(neighbor)), saved.neighbor)
        assert.equal(await dbBytes(), saved.db)
        assert.ok(await fs.stat(journal))
        // A source directory created after interruption must never be overwritten.
        const conflictDir = path.join(store.TRASH_DIR, saved.name)
        await fs.mkdir(conflictDir)
        await fs.writeFile(path.join(conflictDir, 'sentinel.txt'), 'keep interrupted conflict')
        await assert.rejects(api['trash.restore']({ name: saved.name }), /恢复/)
        assert.equal(await fs.readFile(path.join(conflictDir, 'sentinel.txt'), 'utf8'), 'keep interrupted conflict')
        assert.deepEqual(await snapshot(store.paperDir(id)), saved.files)
        await fs.rm(conflictDir, { recursive: true })
        const journalBytes = await fs.readFile(journal)
        await fs.writeFile(journal, JSON.stringify({ ...JSON.parse(journalBytes), name: '..' }))
        await assert.rejects(api['library.list'](), /条目名不合法/)
        await assert.rejects(api['trash.list'](), /条目名不合法/)
        assert.deepEqual(await snapshot(store.paperDir(id)), saved.files)
        await fs.writeFile(journal, journalBytes)
      } finally { fs.rename = rename }
    } else {
      const saved = JSON.parse(await fs.readFile(path.join(root, 'seed.json'), 'utf8'))
      if (scenario === 'cleanup-direct') assert.deepEqual(await api['trash.restore']({ name: saved.name }), { id, restored: true })
      // Discovery in a new process precedes retry, so an in-memory cache cannot hide the missing record.
      const trashFirst = scenario.startsWith('rollback-') || scenario === 'interrupt-move'
      if (trashFirst) assert.ok((await api['trash.list']()).items.some(item => item.name === saved.name))
      const library = (await api['library.list']()).items
      if (!library.some(item => item.id === id)) {
        assert.ok((await api['trash.list']()).items.some(item => item.name === saved.name))
        assert.deepEqual(await api['trash.restore']({ name: saved.name }), { id, restored: true })
      }
      assert.equal((await api['library.list']()).items.filter(item => item.id === id).length, 1)
      assert.equal((await api['trash.list']()).items.some(item => item.id === id), false)
      await assert.rejects(api['trash.restore']({ name: saved.name }))
      assert.deepEqual(await snapshot(store.paperDir(id)), saved.files)
      assert.deepEqual(await snapshot(store.paperDir(neighbor)), saved.neighbor)
      assert.deepEqual(await store.readTrans(id), saved.trans)
      assert.deepEqual(await store.readStudyNotes(id), saved.notes)
      assert.deepEqual(await store.readTrans(neighbor), saved.neighborTrans)
      assert.deepEqual(await store.readStudyNotes(neighbor), saved.neighborNotes)
      assert.equal(await dbBytes(), saved.db, 'translation/study-note DB bytes must not change')
      await assert.rejects(fs.stat(journal), { code: 'ENOENT' })
    }
  } finally { await store.closeDb() }
}

if (process.argv[1] === self) {
  await worker(...process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1 })
}
