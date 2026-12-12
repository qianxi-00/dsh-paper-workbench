import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

// Fault only the real atomic-file boundary; all RPC/store/DB code remains real.
export async function checkStoreConsistency(test, store, api) {
  const persisted = async id => {
    const meta = JSON.parse(await fs.readFile(store.paperFile(id, 'meta.json'), 'utf8'))
    const index = JSON.parse(await fs.readFile(store.INDEX_FILE, 'utf8')).papers.find(p => p.id === id)
    assert.deepEqual(meta, index, 'both persistent authorities must agree')
    assert.deepEqual((await api['library.get']({ id })).meta, index)
    assert.deepEqual((await api['library.list']()).items.find(p => p.id === id), index)
    return meta
  }
  const restart = source => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import * as s from ${JSON.stringify(new URL('../../lib/store.js', import.meta.url).href)};
      import assert from 'node:assert/strict';
      ${source}
      await s.closeDb();
    `], { env: process.env, encoding: 'utf8' })
    assert.equal(child.status, 0, child.stderr)
  }
  for (const fault of ['meta', 'meta-always', 'index-once', 'index-always']) {
    await test(`metadata ${fault}: rejection rolls back disk, restart and independent patch`, async () => {
      const id = `consistency-${fault}`
      await store.addPaper({ id, title: id, topics: ['original'], pageCount: 3 })
      const before = await persisted(id)
      const write = fs.writeFile
      let faults = 0
      fs.writeFile = async (file, ...args) => {
        const prefix = fault.startsWith('meta') ? store.paperFile(id, 'meta.json') : store.INDEX_FILE
        if (String(file).startsWith(prefix + '.tmp-') && (fault.endsWith('always') || faults === 0)) {
          faults++
          throw Object.assign(new Error('SYNTHETIC_META_ENOSPC'), { code: 'ENOSPC' })
        }
        return write(file, ...args)
      }
      try {
        await assert.rejects(api['library.update']({ id, patch: { topics: ['rejected'] } }), { code: 'ENOSPC' })
        assert.ok(faults > 0)
        assert.deepEqual(await persisted(id), before)
      } finally { fs.writeFile = write }
      restart(`
        assert.deepEqual(await s.getMeta(${JSON.stringify(id)}), (await s.listPapers()).find(p => p.id === ${JSON.stringify(id)}));
      `)
      await api['library.update']({ id, patch: { lastReadPage: 2 } })
      const after = await persisted(id)
      assert.deepEqual(after.topics, ['original'])
      assert.equal(after.lastReadPage, 2)
    })
  }
  await test('metadata failed rollback blocks reads and a fresh process durably recovers before an independent patch', async () => {
    const id = 'consistency-recovery'
    await store.addPaper({ id, title: id, topics: ['original'] })
    const before = await persisted(id)
    const write = fs.writeFile
    let metaWrites = 0
    fs.writeFile = async (file, ...args) => {
      if (String(file).startsWith(store.paperFile(id, 'meta.json') + '.tmp-')) {
        if (++metaWrites > 1) throw Object.assign(new Error('SYNTHETIC_ROLLBACK_ENOSPC'), { code: 'ENOSPC' })
      }
      if (String(file).startsWith(store.INDEX_FILE + '.tmp-')) throw Object.assign(new Error('SYNTHETIC_INDEX_ENOSPC'), { code: 'ENOSPC' })
      return write(file, ...args)
    }
    try {
      await assert.rejects(api['library.update']({ id, patch: { topics: ['rejected'] } }), error =>
        error instanceof AggregateError && error.errors.length === 2 && error.errors.every(e => e.code === 'ENOSPC'))
      await assert.rejects(store.getMeta(id), { code: 'ENOSPC' })
      await assert.rejects(store.listPapers(), { code: 'ENOSPC' })
    } finally { fs.writeFile = write }
    restart(`assert.deepEqual(await s.getMeta(${JSON.stringify(id)}), ${JSON.stringify(before)});`)
    assert.deepEqual(await persisted(id), before)
    await api['library.update']({ id, patch: { lastReadPage: 3 } })
    assert.deepEqual((await persisted(id)).topics, ['original'])
  })
  await test('metadata committed index survives interrupted journal cleanup and subsequent process recovery', async () => {
    const id = 'consistency-committed'
    await store.addPaper({ id, title: id })
    const unlink = fs.unlink
    fs.unlink = async (file, ...args) => {
      if (String(file) === path.join(store.DATA_ROOT, '.meta-update.json')) throw Object.assign(new Error('SYNTHETIC_JOURNAL_EACCES'), { code: 'EACCES' })
      return unlink(file, ...args)
    }
    try {
      await assert.rejects(api['library.update']({ id, patch: { topics: ['committed'] } }), { code: 'EACCES' })
      const diskMeta = JSON.parse(await fs.readFile(store.paperFile(id, 'meta.json'), 'utf8'))
      assert.deepEqual(diskMeta.topics, ['committed'])
      assert.deepEqual(JSON.parse(await fs.readFile(store.INDEX_FILE, 'utf8')).papers.find(p => p.id === id), diskMeta)
    } finally { fs.unlink = unlink }
    restart(`assert.deepEqual((await s.getMeta(${JSON.stringify(id)})).topics, ['committed']);`)
    assert.deepEqual((await persisted(id)).topics, ['committed'])
  })
  await test('metadata normal concurrent patches and RPC path whitelist remain intact', async () => {
    const id = 'consistency-normal'
    await store.addPaper({ id, title: id })
    await Promise.all([
      api['library.update']({ id, patch: { topics: ['accepted'] } }),
      api['library.update']({ id, patch: { lastReadPage: 2 } }),
    ])
    const after = await persisted(id)
    assert.deepEqual(after.topics, ['accepted'])
    assert.equal(after.lastReadPage, 2)
    await assert.rejects(api['library.update']({ id, patch: { storage: 'copy' } }))
    assert.deepEqual(await persisted(id), after)
    await assert.rejects(store.updateMeta('../escape', {}))
    assert.ok(JSON.parse(await fs.readFile(store.INDEX_FILE + '.bak', 'utf8')).papers.length)
  })

  const db = await store.getDbBackend()
  const a = 'annotation-scope-a', b = 'annotation-scope-b'
  for (const id of [a, b]) {
    await store.addPaper({ id, title: id, hasText: true })
    await store.writeDoc(id, { version: 1, revision: id, sections: [], paragraphs: [] })
  }
  const ann = id => ({ id: `ann-${id}`, paragraphKey: `paragraph-${id}`, quote: `quote ${id}`, note: `private ${id}`, kind: 'comment', page: 1 })
  for (const operation of ['delete', 'clear']) {
    for (const timing of ['sequential', 'other-paper', 'same-paper', 'same-paper-read-first', 'doc-get', 'doc-get-read-first']) {
      await test(`annotations ${operation}/${timing}: DB, notes and repeated reads stay empty`, async () => {
        for (let attempt = 0; attempt < 12; attempt++) {
          await store.saveAnnotations(a, [ann(a)], { replace: true })
          await store.saveAnnotations(b, [ann(b)], { replace: true })
          const remove = () => api[`annotations.${operation}`]({ id: a, ids: [ann(a).id] })
          if (timing === 'sequential') await remove()
          else {
            const read = () => timing.startsWith('doc-get') ? api['doc.get']({ id: a })
              : api['annotations.list']({ id: timing === 'other-paper' ? b : a })
            await Promise.all(timing.endsWith('read-first') ? [read(), remove()] : [remove(), read()])
          }
          assert.deepEqual(await db.annList(a), [], 'raw DB must stay empty after deletion')
          assert.deepEqual((await store.readNotes(a)).annotations, [], 'notes mirror must stay empty')
          assert.deepEqual(await store.readAnnotations(a), [])
          assert.deepEqual((await api['annotations.list']({ id: a })).annotations, [])
          assert.equal((await db.annList(b))[0].note, ann(b).note)
        }
      })
    }
  }
  await test('legacy migration retries unreadable notes and never deletes before its marker is durable', async () => {
    for (const fault of ['notes-read', 'notes-parse', 'marker-write']) {
      const id = `annotation-migration-${fault}`
      await store.addPaper({ id, title: id })
      await store.writeNotes(id, { highlights: [], annotations: [ann(id)] })
      const method = fault.startsWith('notes') ? 'readFile' : 'writeFile'
      const original = fs[method]
      fs[method] = async (file, ...args) => {
        if (fault.startsWith('notes') ? String(file) === store.paperFile(id, 'notes.json')
          : String(file).startsWith(store.paperFile(id, 'annotations-db.json') + '.tmp-')) {
          if (fault === 'notes-parse') return '{'
          throw Object.assign(new Error('SYNTHETIC_MIGRATION_IO'), { code: 'EACCES' })
        }
        return original(file, ...args)
      }
      try { await assert.rejects(api['annotations.clear']({ id }), fault === 'notes-parse' ? SyntaxError : { code: 'EACCES' }) }
      finally { fs[method] = original }
      await assert.rejects(fs.stat(store.paperFile(id, 'annotations-db.json')), { code: 'ENOENT' })
      assert.equal((await store.readAnnotations(id))[0].note, ann(id).note)
      assert.equal((await api['annotations.clear']({ id })).cleared, 1)
      assert.deepEqual(await store.readAnnotations(id), [])
    }
  })
  await test('legacy notes migrate once; saved edits and intentional empty DB survive stale mirror/reload', async () => {
    const id = 'annotation-legacy'
    await store.addPaper({ id, title: id })
    await store.writeNotes(id, { highlights: [], annotations: [ann(id)] })
    assert.equal((await store.readAnnotations(id))[0].note, ann(id).note)
    await store.saveAnnotations(id, { ...ann(id), note: 'edited' })
    assert.equal((await store.readAnnotations(id))[0].note, 'edited')
    await store.clearAnnotations(id)
    // Emulate an old notes writer/mirror surviving after the DB became intentionally empty.
    await store.writeNotes(id, { highlights: [], annotations: [ann(id)] })
    const reloaded = await import('../../lib/store.js?annotation-consistency-reload')
    assert.deepEqual(await reloaded.readAnnotations(id), [])
    assert.deepEqual(await db.annList(id), [])
    restart(`assert.deepEqual(await s.readAnnotations(${JSON.stringify(id)}), []);`)
  })
  await test('legacy notes can be deleted/cleared before their first read; a failed mirror never reimports them', async () => {
    for (const operation of ['delete', 'clear']) {
      const id = `annotation-legacy-${operation}`
      await store.addPaper({ id, title: id })
      await store.writeNotes(id, { highlights: [], annotations: [ann(id)] })
      const write = fs.writeFile
      fs.writeFile = async (file, ...args) => {
        if (String(file).startsWith(store.paperFile(id, 'notes.json') + '.tmp-')) throw Object.assign(new Error('SYNTHETIC_MIRROR_ENOSPC'), { code: 'ENOSPC' })
        return write(file, ...args)
      }
      try {
        await assert.rejects(api[`annotations.${operation}`]({ id, ids: [ann(id).id] }), error => {
          assert.equal(error.code, 'ANNOTATION_MIRROR_FAILED')
          assert.equal(error.partial, true)
          assert.equal(error.committed, true)
          assert.equal(error.cause.code, 'ENOSPC')
          return true
        })
      } finally { fs.writeFile = write }
      assert.deepEqual(await db.annList(id), [])
      assert.equal((await store.readNotes(id)).annotations.length, 1, 'fault left a real stale disk mirror')
      restart(`assert.deepEqual(await s.readAnnotations(${JSON.stringify(id)}), []);`)
      const retry = await api[`annotations.${operation}`]({ id, ids: [ann(id).id] })
      assert.equal(operation === 'delete' ? retry.removed : retry.cleared, 0, 'committed deletion must not be replayed')
      assert.deepEqual((await store.readNotes(id)).annotations, [], 'healthy retry repairs the stale mirror')
    }
  })
}
