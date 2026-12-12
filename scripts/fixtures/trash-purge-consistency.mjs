import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url)
const scenarios = ['normal', 'db', 'files', 'clips', 'intent', 'cleanup', 'interrupt-intent', 'interrupt-db', 'interrupt-files']

// Real local commit failures, confined to the caller's synthetic library.
export async function blockPurgeCommit(root, engine) {
  if (engine === 'json') {
    const target = path.join(root, 'workbench.json.tmp')
    await fs.mkdir(target)
    return () => fs.rmdir(target)
  }
  const { DatabaseSync } = await import('node:sqlite')
  const lock = new DatabaseSync(path.join(root, 'workbench.db'))
  lock.exec('BEGIN IMMEDIATE')
  return () => { lock.exec('ROLLBACK'); lock.close() }
}

export async function checkTrashPurgeConsistency(test) {
  let sqlite = false
  try { sqlite = typeof (await import('node:sqlite')).DatabaseSync === 'function' } catch { /* Node 20 fallback. */ }
  for (const engine of ['sqlite', 'json']) {
    if (engine === 'sqlite' && !sqlite) { console.log('SKIP trash purge sqlite: node:sqlite unavailable'); continue }
    for (const scenario of scenarios) await test(`trash purge ${engine}/${scenario}: accurate result and cold retry`, async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-purge-'))
      try {
        for (const phase of ['warm', 'cold']) {
          const result = spawnSync(process.execPath, [self, root, engine, scenario, phase], {
            env: { ...process.env, DSH_PAPER_WORKBENCH_DATA: root, PB_DB_ENGINE: engine },
            encoding: 'utf8', windowsHide: true, timeout: 30000,
          })
          assert.equal(result.status, phase === 'warm' && scenario.startsWith('interrupt-') ? 77 : 0, result.stdout + result.stderr)
        }
      } finally { await fs.rm(root, { recursive: true, force: true }) }
    })
  }
}

export async function checkTrashPurgeUi(test, fixture, store, api) {
  const { dbInfo } = await import('../../lib/db.js')
  for (const failure of [false, true]) await test(`trash UI ${dbInfo().engine}: cancel, ${failure ? 'commit failure and retry' : 'successful delete'}`, async () => {
    const id = 'purge-ui-' + (failure ? 'failure' : 'normal')
    await store.addPaper({ id, title: id })
    await store.writeTrans(id, { entries: { p1: { zh: id + ' translation' } } })
    await store.saveStudyNote(id, { id: 'note', markdown: id + ' note' })
    const removed = await api['library.remove']({ id })
    const name = path.basename(removed.trashed)
    let deleteCalls = 0
    const f = await fixture('?embed=1&native=1', async (url, init) => {
      const method = url.split('/api/')[1]
      if (!['trash.list', 'trash.purge', 'trash.restore'].includes(method)) return
      if (method === 'trash.purge') deleteCalls++
      try { const value = await api[method](JSON.parse(init.body || '{}')); return { ok: true, json: async () => ({ ok: true, value }) } }
      catch (error) { return { ok: true, json: async () => ({ ok: false, error: error.message }) } }
    })
    await f.open()
    await f.document.querySelector('[data-act="trash"]').emit('click')
    const row = () => f.document.querySelectorAll('.trash-item').find(item => item.textContent.includes(id))
    const button = text => { const found = row()?.querySelectorAll('button').find(item => item.textContent === text); assert.ok(found, text); return found }
    f.window.confirm = () => false
    await button('彻底删除').emit('click')
    assert.equal(deleteCalls, 0)
    assert.ok((await api['db.export']({})).snapshot.papers[id])
    assert.ok(await fs.stat(removed.trashed))
    f.window.confirm = () => true
    const release = failure ? await blockPurgeCommit(store.DATA_ROOT, dbInfo().engine) : () => {}
    try { await button('彻底删除').emit('click'); await f.settle() }
    finally { await release() }
    if (failure) {
      assert.match(f.toast.textContent, /删除失败/)
      assert.doesNotMatch(f.toast.textContent, /已彻底删除/)
      assert.ok(row(), 'failed row stays available')
      assert.equal(button('恢复').disabled, true)
      assert.ok((await api['db.export']({})).snapshot.papers[id])
      await f.button('关闭').emit('click')
      await f.document.querySelector('[data-act="trash"]').emit('click')
      assert.equal(button('恢复').disabled, true)
      await button('重试彻底删除').emit('click'); await f.settle()
    }
    assert.match(f.toast.textContent, /已彻底删除/)
    assert.equal(row(), undefined)
    assert.equal((await api['db.export']({})).snapshot.papers[id], undefined)
    assert.equal((await api['trash.list']()).items.some(item => item.name === name), false)
    assert.equal(deleteCalls, failure ? 2 : 1)
  })
}

async function worker(root, engine, scenario, phase) {
  const store = await import('../../lib/store.js')
  const { createApi } = await import('../../lib/index.js')
  const { dbInfo } = await import('../../lib/db.js')
  const api = createApi(), id = 'purge-subject', neighbor = 'purge-neighbor'
  assert.equal(dbInfo().engine, engine)
  const absent = file => assert.rejects(fs.stat(file), { code: 'ENOENT' })
  const snapshot = async () => (await api['db.export']({})).snapshot.papers
  try {
    if (phase === 'warm') {
      for (const paperId of [id, neighbor]) {
        await store.addPaper({ id: paperId, title: paperId })
        await store.writeTrans(paperId, { entries: { p1: { zh: paperId + ' translation' } } })
        await store.saveStudyNote(paperId, { id: 'note', markdown: paperId + ' note' })
        await fs.writeFile(path.join(store.paperDir(paperId), 'paper.pdf'), 'synthetic PDF ' + paperId)
      }
      const before = await snapshot()
      let entry = await api['library.remove']({ id })
      const retained = await api['library.remove']({ id: neighbor })
      if (scenario === 'normal') {
        await api['trash.restore']({ name: path.basename(entry.trashed) })
        assert.deepEqual(await snapshot(), before)
        entry = await api['library.remove']({ id })
      }
      const name = path.basename(entry.trashed)
      const clips = store.clipsDir(id)
      // Delayed screenshot files can remain at the original location; they must also be cleaned.
      await fs.mkdir(clips, { recursive: true })
      await fs.writeFile(path.join(clips, 'clip.png'), 'synthetic clip')
      await fs.writeFile(path.join(root, 'seed.json'), JSON.stringify({ name, before, retained: retained.trashed }))
      if (scenario === 'normal') {
        assert.deepEqual(await api['trash.purge']({ name }), { name, id, removed: true })
      } else {
        const rm = fs.rm, writeFile = fs.writeFile, unlink = fs.unlink
        const backend = await store.getDbBackend(), deleteData = backend.deletePaperData
        let release = () => {}, injected = 0
        if (scenario === 'db') release = await blockPurgeCommit(root, engine)
        fs.writeFile = async (file, ...args) => {
          if (String(file).includes('.trash-purge') && scenario === 'intent') {
            injected++; throw new Error('SYNTHETIC_PURGE_INTENT_EIO')
          }
          return writeFile(file, ...args)
        }
        fs.unlink = async file => {
          if (String(file).includes('.trash-purge') && scenario === 'cleanup') {
            injected++; throw new Error('SYNTHETIC_PURGE_CLEANUP_EIO')
          }
          return unlink(file)
        }
        backend.deletePaperData = async (...args) => {
          if (scenario === 'interrupt-intent') process.exit(77)
          const result = await deleteData(...args)
          if (scenario === 'interrupt-db') process.exit(77)
          return result
        }
        fs.rm = async (file, ...args) => {
          if (file === entry.trashed && scenario === 'files') {
            // Partial recursive removal can destroy meta.json before an error.
            injected++; await rm(path.join(file, 'meta.json')); throw new Error('SYNTHETIC_PURGE_FILES_EIO')
          }
          if (file === clips && scenario === 'clips') { injected++; throw new Error('SYNTHETIC_PURGE_CLIPS_EIO') }
          const result = await rm(file, ...args)
          if (file === entry.trashed && scenario === 'interrupt-files') process.exit(77)
          return result
        }
        try {
          await assert.rejects(api['trash.purge']({ name }), scenario === 'db' ? /locked|EISDIR|illegal operation/i : /SYNTHETIC_PURGE/)
        } finally {
          fs.rm = rm; fs.writeFile = writeFile; fs.unlink = unlink
          backend.deletePaperData = deleteData; await release()
        }
        if (scenario !== 'db') assert.equal(injected, 1, 'fault must reach the real cleanup boundary')
        const pending = (await api['trash.list']()).items.find(item => item.name === name)
        assert.equal(pending?.id, id, 'failed purge must retain the original identity')
        if (scenario !== 'intent') {
          assert.equal(pending.pendingPurge, true)
          await assert.rejects(api['trash.restore']({ name }), /删除/)
        }
        if (['db', 'intent'].includes(scenario)) assert.deepEqual(await snapshot(), before)
      }
    } else {
      const saved = JSON.parse(await fs.readFile(path.join(root, 'seed.json'), 'utf8'))
      if (scenario !== 'normal') {
        const item = (await api['trash.list']()).items.find(item => item.name === saved.name)
        assert.equal(item?.id, id, 'new process must discover the same retry entry')
        if (scenario !== 'intent') await assert.rejects(api['trash.restore']({ name: saved.name }), /删除/)
        assert.deepEqual(await api['trash.purge']({ name: saved.name }), { name: saved.name, removed: true, id })
      }
      await absent(path.join(store.TRASH_DIR, saved.name))
      await absent(store.clipsDir(id))
      assert.equal((await api['trash.list']()).items.some(item => item.name === saved.name), false)
      const papers = await snapshot()
      assert.equal(papers[id], undefined, 'full-library backup must exclude deleted data')
      assert.deepEqual(papers[neighbor], saved.before[neighbor])
      assert.equal(await fs.readFile(path.join(saved.retained, 'paper.pdf'), 'utf8'), 'synthetic PDF ' + neighbor)
      assert.deepEqual((await (await store.getDbBackend()).transAll(id)).entries, {})
      assert.deepEqual(await store.readStudyNotes(id), [])
    }
  } finally { await store.closeDb() }
}

if (process.argv[1] === self) await worker(...process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1 })
