import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { childEnvironment } from '../loop/env.mjs'

const self = fileURLToPath(import.meta.url)

// A new process must reconstruct the same records from the index, individual files and public API.
export function readColdLibrary(store, papers) {
  const cold = spawnSync(process.execPath, [self, ...papers.map(paper => paper.id)], {
    env: { ...childEnvironment({}), DSH_PAPER_WORKBENCH_DATA: store.DATA_ROOT, PYTHONUTF8: '1', PB_FORCE_SYNTH_SAMPLE: '1', PADDLE_OCR_TOKEN: '' },
    encoding: 'utf8', windowsHide: true, timeout: 15000,
  })
  assert.equal(cold.status, 0, cold.stderr)
  return JSON.parse(cold.stdout)
}

if (process.argv[1] === self) {
  assert.ok(process.env.DSH_PAPER_WORKBENCH_DATA)
  const store = await import('../../lib/store.js')
  const { createApi } = await import('../../lib/index.js')
  const api = createApi()
  try {
    const { items } = await api['library.list']()
    const records = []
    for (const id of process.argv.slice(2)) {
      const meta = JSON.parse(await readFile(store.paperFile(id, 'meta.json'), 'utf8'))
      assert.deepEqual(items.find(item => item.id === id), meta)
      const record = { meta }
      if (meta.vaultCard) record.card = await api['vault.read']({ id })
      else assert.deepEqual((await api['library.get']({ id })).meta, meta)
      records.push(record)
    }
    console.log(JSON.stringify(records))
  } finally {
    await store.closeDb()
  }
}
