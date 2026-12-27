import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const reply = value => ({ ok: true, json: async () => ({ ok: true, value }) })
const messages = f => f.document.querySelectorAll('.log-msg').map(node => node.textContent)
const toggle = async f => { await f.document.getElementById('logs-toggle').emit('click'); await f.settle() }
const gate = () => { let release; const promise = new Promise(resolve => { release = resolve }); return { promise, release } }

export async function checkLogDrawerLifecycle(check, fixture) {
  for (const engine of ['sqlite', 'json']) {
    if (engine === 'sqlite') {
      try { await import('node:sqlite') } catch { console.log('SKIP log drawer sqlite: node:sqlite unavailable'); continue }
    }
    await check(`log drawer ${engine}: original buttons, real API and 2500ms polling`, async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-log-drawer-'))
      try {
        const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), root, engine], {
          env: { ...process.env, DSH_PAPER_WORKBENCH_DATA: root, PB_DB_ENGINE: engine },
          encoding: 'utf8', windowsHide: true, timeout: 30000,
        })
        assert.equal(child.status, 0, child.stdout + child.stderr)
        console.log(child.stdout.trim())
      } finally { await fs.rm(root, { recursive: true, force: true }) }
    })
  }
  await check('log drawer: obsolete open completion cannot restart polling', async () => {
    const held = gate(), reads = []
    const f = await fixture(undefined, async (url, init) => {
      const { id } = JSON.parse(init.body || '{}')
      if (url.endsWith('/library.get') && id === 'paper-a') await held.promise
      if (url.endsWith('/logs.list')) { reads.push(id); return reply({ events: [{ message: id }], lastSeq: 1 }) }
    })
    f.api.state.logs.open = true
    const old = f.open('paper-a')
    try {
      await f.open('paper-b')
      assert.deepEqual(messages(f), ['paper-b'])
      const timer = f.api.state.logs.timer
      held.release(); await old
      assert.deepEqual(reads, ['paper-b'])
      assert.equal(f.api.state.logs.timer, timer)
    } finally { held.release(); await old; if (f.api.state.logs.open) await toggle(f) }
  })
  await check('log drawer: closing during open prevents a later read or poll restart', async () => {
    const held = gate(), reads = []
    const f = await fixture(undefined, async (url, init) => {
      const { id } = JSON.parse(init.body || '{}')
      if (url.endsWith('/doc.get') && id === 'paper-b') await held.promise
      if (url.endsWith('/logs.list')) { reads.push(id); return reply({ events: [{ message: id }], lastSeq: 1 }) }
    })
    await f.open('paper-a'); await toggle(f)
    const opening = f.open('paper-b')
    try {
      await f.settle(); await toggle(f)
      held.release(); await opening
      assert.deepEqual(reads, ['paper-a'])
      assert.equal(f.api.state.logs.timer, null)
      assert.equal(f.document.querySelector('.log-drawer'), null)
    } finally { held.release(); await opening }
  })
  for (const reopen of [false, true]) await check(`log drawer: late A logs rejected after ${reopen ? 'A-B-A generation change' : 'switch to B'}`, async () => {
    const held = gate(); let aReads = 0
    const f = await fixture(undefined, async (url, init) => {
      if (!url.endsWith('/logs.list')) return
      const { id } = JSON.parse(init.body)
      if (id === 'paper-a' && ++aReads === 1) { await held.promise; return reply({ events: [{ message: 'obsolete A' }], lastSeq: 99 }) }
      return reply({ events: [{ message: 'current ' + id }], lastSeq: 2 })
    })
    try {
      await f.open('paper-a'); await toggle(f)
      await f.open('paper-b')
      if (reopen) await f.open('paper-a')
      held.release(); await f.settle()
      assert.deepEqual(messages(f), ['current paper-' + (reopen ? 'a' : 'b')])
      assert.equal(f.api.state.logs.lastSeq, 2)
      assert.ok(f.api.state.logs.timer)
    } finally { held.release(); if (f.api.state.logs.open) await toggle(f) }
  })
}

async function realApi(engine) {
  const store = await import('../../lib/store.js')
  const db = await import('../../lib/db.js')
  const { createApi, createStreams, setAiRuntime } = await import('../../lib/index.js')
  const api = createApi(), calls = [], intervals = new Set(), pendingLogs = new Set()
  let checks = 0, f
  const equal = (actual, expected) => { assert.deepEqual(actual, expected); checks++ }
  try {
    equal(db.dbInfo().engine, engine)
    await api['settings.set']({ patch: { network: { mode: 'direct' }, obsidian: { enabled: false } } })
    for (const id of ['paper-a', 'paper-b', 'paper-empty', 'paper-window']) {
      await store.addPaper({ id, title: id, pageCount: 6, status: 'reading', topics: [], tags: [] })
    }
    db.jobAppend('paper-a', { message: 'Existing A' })
    db.jobAppend('paper-b', { message: 'Existing B' })
    for (let i = 1; i <= 201; i++) db.jobAppend('paper-window', { message: 'Window ' + i })
    const original = await fs.readFile(new URL('../test-reader-bridge.mjs', import.meta.url), 'utf8')
    const timerStub = 'setInterval: () => 1, clearInterval() {},'
    assert.ok(original.includes(timerStub))
    const prefix = original.split('\nlet passed = 0')[0]
      .replace("new URL('../assets/app/app.js', import.meta.url)", `new URL(${JSON.stringify(new URL('../../assets/app/app.js', import.meta.url).href)})`)
      .replace(timerStub, 'setInterval: (fn, ms) => { const id = globalThis.setInterval(fn, ms); id.unref(); intervals.add(id); return id }, clearInterval: id => { globalThis.clearInterval(id); intervals.delete(id) },')
    globalThis.__logIntervals = intervals
    const { fixture } = await import('data:text/javascript;base64,' + Buffer.from('const intervals = globalThis.__logIntervals;\n' + prefix + '\nexport { fixture };').toString('base64'))
    f = await fixture(undefined, async (url, init) => {
      const method = url.split('/api/')[1], args = JSON.parse(init.body || '{}')
      if (['health', 'ai.models', 'pdf.info', 'pdf.text', 'doc.get', 'figures.list', 'layout.status'].includes(method)) return
      if (method === 'doctor.run') return reply({ checks: [], status: 'ok' })
      assert.equal(typeof api[method], 'function', method)
      calls.push({ method, args })
      const request = Promise.resolve(api[method](args))
      if (method !== 'logs.list') return reply(await request)
      pendingLogs.add(request)
      try { return reply(await request) } finally { pendingLogs.delete(request) }
    })
    const settleLogs = async () => {
      await f.settle()
      while (pendingLogs.size) { await Promise.all([...pendingLogs]); await f.settle() }
    }
    const clickLogs = async () => { await toggle(f); await settleLogs() }
    const clickPaper = async id => {
      const row = f.document.querySelectorAll('.paper-row').find(node => node.getAttribute('title') === id)
      assert.ok(row, 'original library row ' + id)
      await row.emit('click')
      const deadline = Date.now() + 5000
      while (f.api.state.busy || f.api.state.current?.meta.id !== id) {
        assert.ok(Date.now() < deadline, 'paper open deadline'); await f.settle()
      }
      await settleLogs()
    }
    const bootDeadline = Date.now() + 5000
    while (f.api.state.papers.length !== 4) {
      assert.ok(Date.now() < bootDeadline, 'library boot deadline'); await f.settle()
    }
    await f.button('全部展开').emit('click'); await f.settle()
    await clickPaper('paper-a'); await clickLogs()
    equal(messages(f), ['Existing A'])
    equal(intervals.size, 1)
    await clickPaper('paper-b')
    equal(messages(f), ['Existing B'])
    equal(intervals.size, 1)
    const before = calls.filter(call => call.method === 'logs.list').length
    db.jobAppend('paper-b', { message: 'New B', level: 'warn' })
    await new Promise(resolve => setTimeout(resolve, 2800)); await settleLogs()
    equal(calls.filter(call => call.method === 'logs.list').length > before, true)
    equal(messages(f), ['Existing B', 'New B'])
    await clickPaper('paper-b')
    equal(messages(f), ['Existing B', 'New B'])
    equal(intervals.size, 1)
    await clickLogs(); await clickPaper('paper-a')
    equal(intervals.size, 0)
    equal(f.document.querySelector('.log-drawer'), null)
    await clickLogs()
    equal(messages(f), ['Existing A'])
    await clickPaper('paper-empty')
    equal(messages(f), [])
    equal(f.document.querySelector('.log-drawer').textContent.includes('还没有日志'), true)
    equal(intervals.size, 1)
    db.jobAppend('paper-empty', { message: 'First event' })
    await new Promise(resolve => setTimeout(resolve, 2800)); await settleLogs()
    equal(messages(f), ['First event'])
    await clickPaper('paper-window')
    equal(messages(f).length, 200)
    equal(messages(f)[0], 'Window 2')
    equal(messages(f).at(-1), 'Window 201')
    equal((await api['logs.list']({ id: 'paper-a' })).events.map(event => event.message), ['Existing A'])
    equal((await api['logs.list']({ id: 'paper-b' })).events.map(event => event.message), ['Existing B', 'New B'])
    await clickLogs()
    equal(intervals.size, 0)

    // Same-sized log windows must refresh when the terminal event changes.
    const id = 'paper-window', requested = []
    await clickPaper('paper-a')
    await clickPaper(id)
    const paragraphs = Array.from({ length: 401 }, (_, order) => ({
      id: 'p' + order, hash: order.toString(16).padStart(16, '0'), kind: 'body', section: 's1',
      page: 1, order, text: 'Synthetic research paragraph number ' + order,
    }))
    await store.writeDoc(id, { version: 1, pdf: {}, sections: [{ id: 's1', title: 'Section' }], paragraphs })
    setAiRuntime({
      agentDefaultModel: { currentSelection: () => ({ provider: 'synthetic', model: 'normal' }) },
      llm: { async *stream(options) {
        const text = options.messages[0].content[0].text
        const ids = [...text.matchAll(/[{]"id":"([^"]+)","text":/g)].map(match => match[1])
        requested.push(...ids)
        yield { type: 'text-delta', text: JSON.stringify(ids.map(id => ({ id, zh: '译文-' + id }))) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } },
    })
    const streams = createStreams()
    async function translateSection() {
      requested.length = 0
      const state = f.api.state
      const job = f.context.buildJob(['s1'], 'section')
      job.token = state.translateTask
      state.translateJob = { status: 'running', completed: 0, total: 401 }
      state.translateError = ''
      const handlers = f.context.translateHandlers(job)
      let end
      for await (const frame of streams.translate({ id, sectionIds: ['s1'] })) {
        if (frame.event === 'end') end = frame.data
      }
      handlers.end(end)
      await clickLogs()
      const log = (await api['logs.list']({ id })).events.at(-1)
      return { end, log, visible: messages(f).at(-1) }
    }
    const first = await translateSection()
    const tail = paragraphs.at(-1).hash
    equal(requested, paragraphs.slice(0, 400).map(p => p.id))
    equal(Object.keys((await store.readTrans(id)).entries).length, 400)
    equal(first.end.remainingKeys, [tail])
    equal(first.end.partial, true)
    equal([first.end.completed, first.end.total], [400, 401])
    equal(f.api.state.translateJob.remainingKeys, [tail])
    equal(f.document.getElementById('translate-status').textContent, '翻译 400/401 段（部分完成），可重试')
    equal([first.log.extra.status, first.log.level, first.visible], ['partial', 'warn', '翻译部分完成（400/401 段） · 未完成：' + tail])
    equal(first.log.extra.remainingKeys, [tail])
    equal(first.log.extra.partial, true)
    equal([first.log.extra.done, first.log.extra.completed, first.log.extra.total], [400, 400, 401])
    await clickLogs()
    const retry = await translateSection()
    equal(requested, ['p400'])
    equal(Object.keys((await store.readTrans(id)).entries).length, 401)
    equal([retry.end.ok, retry.end.done, retry.end.completed, retry.end.total], [true, 401, 401, 401])
    equal(f.api.state.translateJob.status, 'done')
    equal(f.document.getElementById('translate-status').textContent, '翻译 401/401 段（已完成）')
    equal([retry.log.extra.status, retry.log.extra.done, retry.log.extra.total], ['ok', 401, 401])
    equal(retry.visible, '翻译完成（401/401 段）')
    equal(messages(f).at(-3), first.visible)
    await clickLogs()
    console.log(`log drawer ${engine}: ${checks} assertions passed; real 2800ms waits x2`)
  } finally {
    for (const id of intervals) clearInterval(id)
    delete globalThis.__logIntervals
    await store.closeDb()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await realApi(process.argv[3])
}
