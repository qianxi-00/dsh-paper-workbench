import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url)
const cases = ['normal', 'rename-failure', 'retirement-failure', 'commit-interrupt', 'marker-failure']

export async function checkTransMigrationConsistency(test) {
  let sqliteAvailable = false
  try { sqliteAvailable = typeof (await import('node:sqlite')).DatabaseSync === 'function' }
  catch { /* Node 20 exercises the JSON fallback. */ }
  for (const engine of ['sqlite', 'json']) {
    if (engine === 'sqlite' && !sqliteAvailable) { console.log('SKIP trans migration SQLite: node:sqlite unavailable'); continue }
    for (const scenario of cases) for (const action of ['all', 'keys', 'direct-all', 'direct-keys', 'snapshot']) {
      await test(`${engine} trans migration ${scenario}/${action}: clear and cold reads stay empty`, async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-trans-migration-'))
        try {
          for (const phase of ['seed', 'clear', 'cold', 'cold']) {
            const result = spawnSync(process.execPath, [self, root, engine, scenario, action, phase], {
              env: { ...process.env, DSH_PAPER_WORKBENCH_DATA: root, PB_DB_ENGINE: engine,
                PB_DB_PATH: path.join(root, engine === 'json' ? 'workbench.json' : 'workbench.db') },
              encoding: 'utf8', timeout: 20000, windowsHide: true,
            })
            assert.equal(result.status, phase === 'seed' && scenario === 'commit-interrupt' ? 77 : 0,
              `${phase}: ${result.error || ''}\n${result.stdout}\n${result.stderr}`)
          }
        } finally { await fs.rm(root, { recursive: true, force: true }) }
      })
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  const [, , root, engine, scenario, action, phase] = process.argv
  const store = await import('../../lib/store.js')
  const { createApi } = await import('../../lib/index.js')
  const api = createApi()
  const db = await store.getDbBackend()
  const id = 'legacy-trans', neighbor = 'neighbor-trans'
  const legacyFile = store.paperFile(id, 'trans.json')
  const marker = store.paperFile(id, 'trans-db.json')
  const legacy = { version: 1, target: 'zh', entries: { a: { zh: '旧甲' }, b: { zh: '旧乙' } } }
  const originalRename = fs.rename, originalWrite = fs.writeFile
  try {
    assert.equal((await import('../../lib/db.js')).dbInfo().engine, engine)
    if (phase === 'seed') {
      await store.addPaper({ id, title: 'migration fixture' })
      await store.addPaper({ id: neighbor, title: 'neighbor fixture' })
      await store.writeTrans(neighbor, { entries: { n: { zh: '邻篇' } } })
      await store.writeJsonAtomic(legacyFile, legacy)
      fs.rename = async (from, to, ...args) => {
        if (to === legacyFile + '.migrated' && ['rename-failure', 'retirement-failure'].includes(scenario)) throw new Error('fixture retirement rename')
        return originalRename(from, to, ...args)
      }
      fs.writeFile = async (file, ...args) => {
        if (String(file).startsWith(legacyFile + '.tmp-') && scenario === 'retirement-failure') throw new Error('fixture retirement write')
        if (String(file).startsWith(marker + '.tmp-') && scenario === 'marker-failure') throw new Error('fixture marker write')
        return originalWrite(file, ...args)
      }
      if (scenario === 'commit-interrupt') {
        const migrate = db.migrateTransJson.bind(db)
        db.migrateTransJson = async (...args) => { await migrate(...args); process.exit(77) }
      }
      if (scenario === 'marker-failure') {
        await assert.rejects(store.readTrans(id), /fixture marker write/)
        await assert.rejects(store.clearTrans(id), /fixture marker write/)
        await assert.rejects(store.deleteTransKeys(id, ['a', 'b']), /fixture marker write/)
        await assert.rejects(store.writeTrans(id, { entries: {} }), /fixture marker write/)
        assert.deepEqual(JSON.parse(await fs.readFile(legacyFile, 'utf8')), legacy)
        assert.deepEqual(Object.keys((await db.transAll(id)).entries).sort(), ['a', 'b'])
      } else {
        assert.deepEqual(Object.keys((await api['trans.get']({ id })).entries).sort(), ['a', 'b'])
        if (scenario === 'retirement-failure') assert.deepEqual(JSON.parse(await fs.readFile(legacyFile, 'utf8')), legacy)
        if (scenario === 'normal') await fs.stat(legacyFile + '.migrated')
        if (scenario === 'rename-failure') assert.deepEqual(JSON.parse(await fs.readFile(legacyFile, 'utf8')).entries, {})
      }
    } else if (phase === 'clear') {
      // No store read before these operations: interrupted commits must also recover here.
      if (action === 'snapshot') await store.writeTrans(id, { entries: {} })
      else if (action === 'direct-all') assert.equal(await store.clearTrans(id), 2)
      else if (action === 'direct-keys') assert.equal(await store.deleteTransKeys(id, ['a', 'b']), 2)
      else {
        const result = await api['trans.clear'](action === 'keys' ? { id, keys: ['a', 'b'] } : { id })
        assert.equal(result.removed, 2)
      }
      assert.deepEqual((await db.transAll(id)).entries, {})
      for (let i = 0; i < 2; i++) assert.deepEqual((await api['trans.get']({ id })).entries, {})
    } else {
      assert.deepEqual((await store.readTrans(id)).entries, {})
      assert.deepEqual((await api['trans.get']({ id })).entries, {})
    }
    assert.equal((await store.readTrans(neighbor)).entries.n.zh, '邻篇')
  } finally {
    fs.rename = originalRename; fs.writeFile = originalWrite
    await store.closeDb()
  }
}
