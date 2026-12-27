// Real manager -> AI -> store: sibling cancellation must not hide a failed write.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { childEnvironment } from './loop/env.mjs'

const mode = process.argv[2]
if (!mode) {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-translation-persistence-'))
  let failed = 0
  try {
    for (const scenario of ['record-serial', 'record-concurrent', 'cache-concurrent', 'pause-concurrent']) {
      const env = Object.assign(childEnvironment({}), { DSH_PAPER_WORKBENCH_DATA: path.join(data, scenario), PYTHONUTF8: '1', PB_FORCE_SYNTH_SAMPLE: '1', PADDLE_OCR_TOKEN: '' })
      const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), scenario], { env, shell: false, windowsHide: true, encoding: 'utf8', timeout: 20000 })
      process.stdout.write(result.stdout || '')
      process.stderr.write(result.stderr || '')
      if (result.status !== 0) failed++
      console.log(`${result.status === 0 ? 'PASS' : 'FAIL'} persistence ${scenario}`)
    }
  } finally { await fs.rm(data, { recursive: true, force: true }) }
  assert.equal(failed, 0, 'all persistence and user-pause boundaries must pass')
} else {
  const store = await import('../lib/store.js')
  const { createAi } = await import('../lib/ai.js')
  const { createTranslateJobManager, JOB_FILE } = await import('../lib/translate-jobs.js')
  const id = 'persistence-' + mode
  const pause = mode === 'pause-concurrent'
  const paragraphs = Array.from({ length: 12 }, (_, n) => ({ id: 'p' + n, hash: createHash('sha1').update('persistence-' + n).digest('hex').slice(0, 16), text: 'Synthetic paragraph number ' + n, kind: 'body', section: 's1', page: 1, order: n }))
  const calls = [], writes = [], frames = []
  let fault = true, failures = 0, aborted = 0, blocked = false
  const message = mode.startsWith('record-') ? 'Synthetic checkpoint EIO' : 'Synthetic cache EIO'
  const until = async predicate => {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)) }
    throw new Error('persistence boundary timed out')
  }
  const proxy = { ...store,
    async writeJsonAtomic(file, value) {
      if (file.endsWith(JOB_FILE) && Object.keys(value.retranslatedEntries || {}).length) {
        writes.push({ kind: 'record', keys: Object.keys(value.retranslatedEntries) })
        if (fault && mode.startsWith('record-')) { failures++; throw Object.assign(new Error(message), { code: 'EIO' }) }
      }
      return store.writeJsonAtomic(file, value)
    },
    async mergeTrans(paper, patch) {
      const saved = await store.readJson(store.paperFile(paper, JOB_FILE))
      for (const [key, value] of Object.entries(patch.entries)) assert.equal(saved.retranslatedEntries[key], value.zh, 'checkpoint must precede each real cache commit')
      writes.push({ kind: 'cache', keys: Object.keys(patch.entries) })
      if (fault && mode === 'cache-concurrent') { failures++; throw Object.assign(new Error(message), { code: 'EIO' }) }
      return store.mergeTrans(paper, patch)
    },
  }
  const llm = { stream(options) { return (async function* () {
    const prompt = options.messages[0].content[0].text
    const ids = [...prompt.matchAll(/\{"id":"([^"]+)","text":/g)].map(match => match[1])
    assert.ok(ids.length)
    calls.push(ids)
    if (fault && ids.includes('p0')) await new Promise(resolve => setTimeout(resolve, 1150))
    if (fault && ids.includes('p6')) {
      blocked = true
      await new Promise((resolve, reject) => {
        const abort = () => { aborted++; const error = new Error('Synthetic sibling cancellation'); error.name = 'AbortError'; reject(error) }
        if (options.signal.aborted) abort()
        else options.signal.addEventListener('abort', abort, { once: true })
      })
    }
    yield { type: 'text-delta', text: JSON.stringify(ids.map(key => ({ id: key, zh: '新译-' + key }))) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })() } }
  const ai = createAi({ store: proxy, getServices: () => ({ llm, agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'persistence' }) } }) })
  const manager = createTranslateJobManager({ store: proxy, ai })
  let unsubscribe
  try {
    await store.addPaper({ id, title: 'Synthetic persistence' })
    await store.writeDoc(id, { version: 1, pdf: {}, sections: [{ id: 's1', title: 'Synthetic' }], paragraphs })
    await store.mergeTrans(id, { entries: Object.fromEntries(paragraphs.map(p => [p.hash, { zh: '旧译-' + p.id }])) })
    await manager.startJob({ paperId: id, scope: 'all', retranslate: true, concurrency: mode.endsWith('serial') ? 1 : 2 })
    unsubscribe = manager.subscribe(id, frame => frames.push(frame))
    if (pause) {
      await until(() => blocked && writes.some(write => write.kind === 'cache'))
      assert.equal((await manager.pauseJob(id)).status, 'paused')
    } else await until(async () => (await manager.status(id)).status !== 'running')
    const terminal = await manager.status(id)
    const saved = await store.readJson(store.paperFile(id, JOB_FILE))
    assert.equal(terminal.status, pause ? 'paused' : 'error', 'internal sibling abort cannot masquerade as a user pause')
    assert.equal(saved.retranslate, true, 'failed writes must not erase the persisted task intent')
    assert.notEqual(saved.status, 'done', 'an uncommitted failed run cannot be durably complete')
    assert.equal(terminal.completed, pause ? 6 : 0, 'only committed translations count toward completion')
    assert.equal(terminal.partial, true)
    assert.deepEqual(terminal.remainingKeys, paragraphs.slice(pause ? 6 : 0).map(p => p.hash))
    assert.deepEqual(saved.remainingKeys, terminal.remainingKeys)
    assert.equal(saved.status, terminal.status)
    if (mode.startsWith('record-')) assert.deepEqual(saved.retranslatedEntries, {})
    if (pause) {
      assert.ok(!terminal.error)
      assert.equal(failures, 0)
      assert.ok(!frames.some(frame => frame.event === 'error' && frame.data?.fatal))
    } else {
      assert.equal(terminal.error, message, 'preserve the original non-cancellation error')
      assert.ok(failures > 0)
      assert.ok(frames.some(frame => frame.event === 'error' && frame.data?.fatal && frame.data.message === message), 'subscribers must receive the real fatal error')
      const cache = await store.readTrans(id)
      for (const p of paragraphs) assert.equal(cache.entries[p.hash].zh, '旧译-' + p.id)
    }
    if (mode.endsWith('concurrent')) assert.equal(aborted, 1)
    fault = false
    calls.length = 0
    await manager.resumeJob(id)
    await until(async () => (await manager.status(id)).status === 'done')
    assert.deepEqual(calls.flat(), paragraphs.slice(pause ? 6 : 0).map(p => p.id), 'request only work without a committed matching result')
    const final = await store.readTrans(id)
    for (const p of paragraphs) assert.equal(final.entries[p.hash].zh, '新译-' + p.id)
    assert.equal((await store.readJson(store.paperFile(id, JOB_FILE))).status, 'done')
    console.log(JSON.stringify({ mode, terminal, aborted, failures, retryCalls: calls, writes }))
  } finally { unsubscribe?.(); await store.closeDb() }
}
