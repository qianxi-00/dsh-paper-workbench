// Public RPC, real SQLite/JSON files, reopen and independent-process coverage.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { invalidPaperShapes, paperPayload } from './fixtures/db-import-cases.mjs'

const script = fileURLToPath(import.meta.url)
if (!process.argv.includes('--engine') && !process.argv.includes('--read')) {
  let failed = false
  for (const engine of ['sqlite', 'json']) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pb-import-'))
    try {
      const run = spawnSync(process.execPath, [script, '--engine'], {
        env: { ...process.env, DSH_PAPER_WORKBENCH_DATA: root, PB_DB_PATH: path.join(root, 'workbench.db'), PB_DB_ENGINE: engine },
        encoding: 'utf8', timeout: 120000, windowsHide: true,
      })
      process.stdout.write(run.stdout || '')
      process.stderr.write(run.stderr || '')
      if (run.status !== 0) { failed = true; console.error('FAIL engine ' + engine, run.error || run.status) }
    } finally {
      const relative = path.relative(os.tmpdir(), root)
      assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative))
      await rm(root, { recursive: true, force: true })
    }
  }
  process.exitCode = failed ? 1 : 0
} else {
  const { createApi } = await import('../lib/index.js')
  const { getDbBackend } = await import('../lib/store.js')
  const db = await import('../lib/db.js')
  const api = createApi()
  const backend = await getDbBackend()
  const exported = async () => (await api['db.export']({ paperIds: ['paper-first', 'paper-target', 'paper-neighbor'] })).snapshot
  if (process.argv.includes('--read')) {
    console.log(JSON.stringify((await exported()).papers))
    await backend.close()
  } else {
    let passed = 0, failed = 0
    const check = async (name, run) => {
      try { await run(); passed++; console.log('PASS ' + process.env.PB_DB_ENGINE + ' ' + name) }
      catch (error) { failed++; console.error('FAIL ' + process.env.PB_DB_ENGINE + ' ' + name, error) }
    }
    const snapshot = { format: 'dsh-paper-workbench-db', version: 1,
      papers: { 'paper-first': paperPayload('First'), 'paper-target': paperPayload('Target'), 'paper-neighbor': paperPayload('Neighbor') } }
    const restore = () => api['db.import']({ snapshot, mode: 'replace' })
    const coldRead = () => {
      const run = spawnSync(process.execPath, [script, '--read'], { env: process.env, encoding: 'utf8', timeout: 30000, windowsHide: true })
      assert.equal(run.status, 0, run.stderr)
      return JSON.parse(run.stdout.trim())
    }
    await restore()
    const actualEngine = db.dbInfo().engine
    if (actualEngine !== process.env.PB_DB_ENGINE) console.log('SKIP native SQLite unavailable; SQLite request uses JSON fallback')
    for (const mode of ['merge', 'replace']) {
      for (const [index, [field, data]] of invalidPaperShapes.entries()) {
        await check(mode + ' rejects ' + field + ' shape ' + index + ' without changing any paper', async () => {
          await restore()
          const before = (await exported()).papers
          const bytes = await readFile(db.dbPath())
          const bad = { ...snapshot, papers: {
            'paper-first': { translations: { entries: { candidate: 'must not be written' } } },
            'paper-target': data,
          } }
          await assert.rejects(api['db.import']({ snapshot: bad, mode }), error =>
            error.message.includes('paper-target') && (field === 'paper' || error.message.includes(field)))
          assert.deepEqual((await exported()).papers, before)
          assert.deepEqual(await readFile(db.dbPath()), bytes, 'database file bytes')
          await backend.close()
          assert.deepEqual((await exported()).papers, before, 'closed and reopened connection')
          await backend.close()
          assert.deepEqual(coldRead(), before, 'independent process')
        })
      }
      await check(mode + ' retains record-level rollback across papers', async () => {
        await restore()
        const before = (await exported()).papers
        const bad = { ...snapshot, papers: {
          'paper-first': { translations: { entries: { candidate: 'rollback' } } },
          'paper-target': { studyNotes: [{ id: 'invalid', markdown: '' }] },
        } }
        await assert.rejects(api['db.import']({ snapshot: bad, mode }), /markdown/)
        assert.deepEqual((await exported()).papers, before)
        await backend.close()
        assert.deepEqual(coldRead(), before)
      })
    }
    await check('full export/import, partial merge and explicit empty replace keep their contract', async () => {
      await restore()
      const complete = await exported()
      await api['db.import']({ snapshot: complete, mode: 'replace' })
      let papers = (await exported()).papers
      for (const [id, label] of [['paper-first', 'First'], ['paper-target', 'Target'], ['paper-neighbor', 'Neighbor']]) {
        assert.deepEqual(papers[id].translations.entries, { original: label })
        assert.equal(papers[id].annotations[0].quote, label)
        assert.equal(papers[id].studyNotes[0].markdown, 'Note ' + label)
        assert.deepEqual(papers[id].review.stats, { paragraphs: 1 })
      }
      const neighbor = papers['paper-neighbor']
      for (const data of [{}, { translations: {} }, { translations: { entries: { extra: 'Extra' } } }, { annotations: [] }, { studyNotes: [] }, { review: null }]) {
        await api['db.import']({ snapshot: { ...snapshot, papers: { 'paper-target': data } } })
      }
      papers = (await exported()).papers
      assert.deepEqual(papers['paper-target'].translations.entries, { original: 'Target', extra: 'Extra' })
      assert.equal(papers['paper-target'].annotations.length, 1)
      assert.equal(papers['paper-target'].studyNotes.length, 1)
      assert.deepEqual(papers['paper-target'].review.stats, { paragraphs: 1 })
      for (const data of [{}, { translations: {}, annotations: [], studyNotes: [], review: null }]) {
        await restore()
        await api['db.import']({ snapshot: { ...snapshot, papers: { 'paper-target': data } }, mode: 'replace' })
        papers = (await exported()).papers
        assert.deepEqual(papers['paper-target'].translations.entries, {})
        assert.deepEqual(papers['paper-target'].annotations, [])
        assert.deepEqual(papers['paper-target'].studyNotes, [])
        assert.equal(papers['paper-target'].review, null)
        // Neighbor content survives; restore can legitimately refresh row timestamps.
        assert.equal(papers['paper-neighbor'].annotations[0].quote, neighbor.annotations[0].quote)
        await backend.close()
        assert.deepEqual(coldRead(), papers)
      }
      await assert.rejects(api['db.import']({ snapshot: { ...snapshot, version: 999 }, mode: 'replace' }), /格式/)
    })
    await backend.close()
    console.log(`db.import ${actualEngine}: ${passed} PASS / ${failed} FAIL`)
    process.exitCode = failed ? 1 : 0
  }
}
