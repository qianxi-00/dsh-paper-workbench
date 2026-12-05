// Public manager -> real AI -> real store, across separate Node processes.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { childEnvironment } from './loop/env.mjs'

const [phase, mode] = process.argv.slice(2)
const hash = text => createHash('sha1').update(text).digest('hex').slice(0, 16)
const until = async predicate => {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('translation lifecycle timed out')
}

if (!phase) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-retranslate-resume-'))
  const scenarios = ['single', 'partial', 'cold-running', 'normal', 'error', 'uninterrupted', 'explicit', 'missing-cache', 'concurrent', 'uncommitted', 'legacy', 'all', 'titles']
  let failed = 0
  try {
    for (const scenario of scenarios) {
      try {
        const env = childEnvironment({})
        Object.assign(env, { DSH_PAPER_WORKBENCH_DATA: path.join(root, scenario), PYTHONUTF8: '1', PB_FORCE_SYNTH_SAMPLE: '1', PADDLE_OCR_TOKEN: '' })
        const observations = []
        for (const stage of ['seed', 'resume']) {
          const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), stage, scenario], {
            env, encoding: 'utf8', shell: false, windowsHide: true, timeout: 25000,
          })
          process.stdout.write(result.stdout || '')
          process.stderr.write(result.stderr || '')
          assert.equal(result.status, 0, `${scenario}/${stage}: ${result.error?.message || 'child assertions failed'}`)
          observations.push(JSON.parse(result.stdout.trim().split('\n').at(-1)))
        }
        assert.notEqual(observations[0].pid, observations[1].pid, 'cold recovery must use a distinct OS process')
        console.log('PASS retranslate lifecycle ' + scenario)
      } catch (error) {
        failed++
        console.error('FAIL retranslate lifecycle ' + scenario + ': ' + error.message)
      }
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
  console.log(`LIFECYCLE scenarios=${scenarios.length} failed=${failed}`)
  process.exitCode = failed ? 1 : 0
} else {
  const store = await import('../lib/store.js')
  const { createAi } = await import('../lib/ai.js')
  const { createTranslateJobManager, JOB_FILE } = await import('../lib/translate-jobs.js')
  const id = 'retranslate-' + mode
  const retranslate = mode !== 'normal'
  const count = mode === 'single' ? 1 : 12
  const paragraphs = Array.from({ length: count + 1 }, (_, n) => ({
    id: 'p' + n, hash: hash('paragraph-' + n), text: 'Synthetic research paragraph number ' + n,
    kind: 'body', page: 1, order: n, section: n < count ? 's1' : 's2',
  }))
  const selected = mode === 'all' ? paragraphs : paragraphs.slice(0, count)
  const complete = mode === 'single' ? 0 : mode === 'uninterrupted' ? count : 6
  const calls = []
  let blocked = false, aborted = 0
  const llm = {
    stream(options) {
      return (async function* () {
        const prompt = options.messages[0].content[0].text
        if (prompt.includes('待翻译标题（每行一个 JSON 字符串）：')) {
          calls.push(['title'])
          yield { type: 'text-delta', text: JSON.stringify({ Selected: '首轮标题' }) }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        const ids = [...prompt.matchAll(/\{"id":"([^"]+)","text":/g)].map(match => match[1])
        // A single-paragraph fallback uses a different prompt; failure mode must fail that too.
        if (!ids.length && mode === 'error' && phase === 'seed') throw new Error('Synthetic upstream failure')
        assert.ok(ids.length, 'fixture expects the real batch prompt')
        calls.push(ids)
        if (mode === 'cold-running' && phase === 'seed' && calls.length === 1) await new Promise(resolve => setTimeout(resolve, 1100))
        if (phase === 'seed' && mode !== 'uninterrupted' && calls.filter(call => call[0] !== 'title').length > (complete ? 1 : 0)) {
          if (mode === 'error') throw new Error('Synthetic upstream failure')
          blocked = true
          await new Promise((resolve, reject) => {
            const abort = () => { aborted++; const error = new Error('Synthetic cancellation'); error.name = 'AbortError'; reject(error) }
            if (options.signal.aborted) abort()
            else options.signal.addEventListener('abort', abort, { once: true })
          })
        }
        yield { type: 'text-delta', text: JSON.stringify(ids.map(key => ({ id: key, zh: (phase === 'seed' ? '首轮-' : '续译-') + key }))) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const ai = createAi({ store, getServices: () => ({ llm, agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'm1' }) } }) })
  const manager = createTranslateJobManager({ ai, store })
  try {
    if (phase === 'seed') {
      await store.addPaper({ id, title: 'Synthetic lifecycle' })
      await store.writeDoc(id, { version: 1, pdf: {}, title: 'Synthetic lifecycle', sections: [
        { id: 's1', title: 'Selected', hash: hash('s1') }, { id: 's2', title: 'Untouched', hash: hash('s2') },
      ], paragraphs })
      if (retranslate) await store.mergeTrans(id, { entries: Object.fromEntries(paragraphs.map(p => [p.hash, { zh: '旧译-' + p.id }])) })
      if (mode === 'titles') await store.mergeTrans(id, { entries: { ['t:' + hash('s1')]: { zh: '旧标题' }, ['t:' + hash('s2')]: { zh: '范围外旧标题' } } })
      if (mode === 'uncommitted') {
        const backend = await store.getDbBackend()
        backend.transMerge = async () => { throw Object.assign(new Error('Synthetic translation cache EIO'), { code: 'EIO' }) }
      }
      const scope = mode === 'single' ? { scope: 'paragraph', keys: [selected[0].hash] } : mode === 'all' ? { scope: 'all' } : { scope: 'section', sectionId: 's1', titles: mode === 'titles' }
      await manager.startJob({ paperId: id, ...scope, retranslate, concurrency: mode === 'concurrent' ? 2 : 1 })
      if (['error', 'uninterrupted'].includes(mode)) {
        await until(async () => (await manager.status(id)).status === (mode === 'error' ? 'error' : 'done'))
      } else {
        await until(() => blocked)
        if (mode === 'concurrent') await until(async () => (await manager.status(id)).completed === complete)
        if (mode === 'cold-running') {
          // Observe a durable boundary while the real second request remains in flight, then exit.
          await until(async () => (await store.readJson(store.paperFile(id, JOB_FILE)))?.completed === complete)
          await until(async () => (await store.readTrans(id)).entries[selected[0].hash]?.zh === '首轮-p0')
        } else {
          assert.equal((await manager.pauseJob(id)).status, 'paused')
          assert.equal(aborted, 1, 'pause must reach the in-flight transport')
          const before = await store.readTrans(id)
          assert.deepEqual(selected.slice(0, complete).map(p => before.entries[p.hash]?.zh), selected.slice(0, complete).map(p => (mode === 'uncommitted' ? '旧译-' : '首轮-') + p.id))
        }
      }
      if (mode === 'missing-cache') await store.mergeTrans(id, { entries: { [selected[0].hash]: { zh: '旧译-p0' } } })
      if (mode === 'legacy') {
        const saved = await store.readJson(store.paperFile(id, JOB_FILE))
        delete saved.retranslatedEntries
        await store.writeJsonAtomic(store.paperFile(id, JOB_FILE), saved)
      }
      console.log(JSON.stringify({ pid: process.pid, phase, mode, calls, aborted, job: await manager.status(id) }))
    } else {
      const recovered = await manager.status(id)
      assert.equal(recovered.status, mode === 'error' ? 'error' : mode === 'uninterrupted' ? 'done' : 'paused')
      assert.equal(recovered.scope, mode === 'single' ? 'paragraph' : mode === 'all' ? 'all' : 'section')
      if (!['single', 'all'].includes(mode)) assert.equal(recovered.sectionId, 's1')
      if (mode !== 'uninterrupted') {
        await manager.resumeJob(id, mode === 'explicit' ? { retranslate: true } : {})
        await until(async () => (await manager.status(id)).status === 'done')
      }
      const expectedIds = mode === 'uninterrupted' ? [] : ['explicit', 'uncommitted', 'legacy'].includes(mode) ? selected.map(p => p.id) : mode === 'missing-cache' ? ['p0', ...selected.slice(complete).map(p => p.id)] : selected.slice(complete).map(p => p.id)
      assert.deepEqual(calls.flat(), expectedIds, 'resume must request exactly unfinished work, including old cached translations')
      const trans = await store.readTrans(id)
      for (const p of selected) assert.equal(trans.entries[p.hash]?.zh, (expectedIds.includes(p.id) ? '续译-' : '首轮-') + p.id, 'completed work must survive unchanged')
      if (mode !== 'all') assert.equal(trans.entries[paragraphs[count].hash]?.zh, retranslate ? '旧译-p' + count : undefined, 'scope cannot expand on resume')
      if (mode === 'titles') {
        assert.equal(trans.entries['t:' + hash('s1')]?.zh, '首轮标题', 'completed section title must survive unchanged')
        assert.equal(trans.entries['t:' + hash('s2')]?.zh, '范围外旧标题', 'title scope must not expand')
      }
      const final = await manager.status(id)
      assert.equal(final.completed, selected.length + (mode === 'titles' ? 1 : 0))
      assert.equal((await store.readJson(store.paperFile(id, JOB_FILE))).status, 'done')
      console.log(JSON.stringify({ pid: process.pid, phase, mode, calls, job: final }))
    }
  } finally {
    await store.closeDb()
  }
  // cold-running intentionally leaves an in-flight promise without carrying any heap to resume.
  if (mode === 'cold-running' && phase === 'seed') process.exit(0)
}
