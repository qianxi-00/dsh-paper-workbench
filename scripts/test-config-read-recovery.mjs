/** Cold configuration reads use real API/store and isolated child processes. */
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { childEnvironment } from './loop/env.mjs'

const mode = process.argv[2]
const isolated = root => ({ ...childEnvironment({}), DSH_PAPER_WORKBENCH_DATA: root, PYTHONUTF8: '1', PB_FORCE_SYNTH_SAMPLE: '1', PADDLE_OCR_TOKEN: '' })
if (!mode) {
  for (const scenario of ['EIO-once', 'EACCES-once', 'EIO-persistent', 'EACCES-persistent', 'parse', 'missing', 'migration']) {
    await test('configuration cold read: ' + scenario, async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-config-read-'))
      try {
        const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), scenario], { env: isolated(root), encoding: 'utf8', windowsHide: true, timeout: 20000 })
        assert.equal(child.status, 0, child.stdout + child.stderr)
      } finally { await fsp.rm(root, { recursive: true, force: true }) }
    })
  }
} else {
  const root = process.env.DSH_PAPER_WORKBENCH_DATA
  assert.ok(root)
  const file = path.join(root, 'config.json')
  const saved = { storage: 'copy', python: 'synthetic-python', vault: path.join(root, 'vault'), kb: 'synthetic-kb', obsidian: { enabled: true, syncStatus: false }, ai: { concurrency: 23, temperature: 0.6 }, ocr: { token: 'synthetic-ocr-does-not-authenticate', model: 'PP-StructureV3', chart: true }, network: { mode: 'direct', proxyUrl: '' }, topics: { custom: ['retained topic'], subscribed: ['llm-agents'], feedSource: 'arxiv' }, ui: { zoom: 'fit-width', tab: 'online' } }
  await fsp.mkdir(saved.vault)
  if (mode === 'migration') delete saved.obsidian
  const valid = JSON.stringify(saved, null, 2) + '\n'
  const original = mode === 'parse' ? '{ invalid saved configuration' : valid
  if (mode !== 'missing') await fsp.writeFile(file, original)
  const store = await import('../lib/store.js')
  const reloaded = await import('../lib/store.js?cold-recovery')
  const { createApi } = await import('../lib/index.js')
  const { runDoctor } = await import('../lib/doctor.js')
  const api = createApi()
  const read = fsp.readFile
  let faultActive = mode.includes('-')
  const fault = Object.assign(new Error('SYNTHETIC_CONFIG_READ_' + mode.split('-')[0]), { code: mode.split('-')[0] })
  fsp.readFile = async function (target, ...args) {
    if (String(target) === file && faultActive) {
      if (mode.endsWith('-once')) faultActive = false
      throw fault
    }
    return read.call(this, target, ...args)
  }
  try {
    if (mode === 'missing') {
      assert.equal((await api['settings.get']()).config.storage, 'link')
      await api['settings.set']({ patch: { ui: { zoom: 'fit-page' } } })
      assert.equal((await store.getConfig()).ui.zoom, 'fit-page')
    } else {
      if (mode !== 'migration') {
        await test('cold read rejects instead of publishing defaults', async () => {
          await assert.rejects(api['settings.get'](), mode === 'parse' ? SyntaxError : error => error === fault)
        })
        if (mode.endsWith('-persistent') || mode === 'parse') {
          await test('unrelated save rejects before touching saved bytes', async () => {
            await assert.rejects(api['settings.set']({ patch: { ui: { zoom: 'fit-page' } } }))
            assert.equal(await read(file, 'utf8'), original)
          })
          await test('doctor reports the read problem rather than user-disabled Vault', async () => {
            const report = await runDoctor({ store, checks: ['vault'], detectVault: () => null, findPython: async () => null, dbInfo: async () => ({}) })
            assert.doesNotMatch(report.checks[0].detail, /已在设置中关闭/)
            assert.match(report.checks[0].detail, mode === 'parse' ? /JSON|position|property/i : /SYNTHETIC_CONFIG_READ/)
          })
        }
        faultActive = false
        if (mode === 'parse') await fsp.writeFile(file, valid)
      }
      await test('ordinary read retries, patch preserves all unrelated fields, and restart agrees', async () => {
        const recovered = await store.getConfig()
        for (const key of ['storage', 'python', 'vault', 'kb', 'network', 'topics']) assert.deepEqual(recovered[key], saved[key])
        assert.equal(recovered.obsidian.enabled, true)
        assert.equal(recovered.ai.concurrency, 23)
        const exposed = (await api['settings.get']()).config
        assert.equal(exposed.ocr.configured, true)
        assert.equal(Object.hasOwn(exposed.ocr, 'token'), false)
        await api['settings.set']({ patch: { ui: { zoom: 'fit-page' } } })
        const after = await reloaded.getConfig()
        assert.deepEqual(after, { ...recovered, ui: { ...recovered.ui, zoom: 'fit-page' } })
        assert.deepEqual(JSON.parse(await read(file, 'utf8')), after)
        const code = `import assert from 'node:assert/strict';import{getConfig}from ${JSON.stringify(new URL('../lib/store.js', import.meta.url).href)};import{readFile}from'node:fs/promises';assert.deepEqual(await getConfig(),JSON.parse(await readFile(${JSON.stringify(file)},'utf8')))`
        const cold = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: isolated(root), encoding: 'utf8', windowsHide: true, timeout: 10000 })
        assert.equal(cold.status, 0, cold.stderr)
      })
    }
  } finally { fsp.readFile = read; await store.closeDb() }
}
