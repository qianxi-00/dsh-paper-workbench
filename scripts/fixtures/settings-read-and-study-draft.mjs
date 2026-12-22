import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { childEnvironment } from '../loop/env.mjs'

const reply = value => ({ ok: true, json: async () => ({ ok: true, value }) })
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const plain = value => JSON.parse(JSON.stringify(value))
const until = async (f, predicate) => { for (let i = 0; i < 100 && !predicate(); i++) await f.settle(); assert.ok(predicate(), 'expected request/render completes') }
const opener = f => f.document.querySelectorAll('button').find(node => ['设置', '设置与环境自检'].includes(node.getAttribute('title')))

export async function checkSettingsReadAndStudyDraft(check, fixture, store, api) {
  for (const scenario of ['delayed', 'failed', 'reopen-success', 'reopen-failure']) {
    await check('settings initial read preserves unrelated preferences: ' + scenario, async () => {
      await api['settings.set']({ patch: { storage: 'link', python: 'synthetic-retained-python', network: { mode: 'direct' }, obsidian: { enabled: false }, topics: { subscribed: ['llm-agents'], custom: ['synthetic retained keyword'] } } })
      const before = await store.getConfig(), gate = deferred()
      const writes = []
      let reads = 0
      const f = await fixture('', async (url, init = {}) => {
        const method = url.split('/api/')[1], args = init.body ? JSON.parse(init.body) : {}
        if (method === 'doctor.run') return reply({ ok: true, checks: [] })
        if (!['settings.get', 'settings.set', 'ai.settings.get', 'ai.settings.set', 'search.topics'].includes(method)) return
        if (method.endsWith('.set')) writes.push(method)
        if (method === 'settings.get' && ++reads === 1) {
          const value = await api[method](args)
          await gate.promise
          if (scenario === 'failed' || scenario === 'reopen-failure') return { ok: false, status: 500, json: async () => ({ error: 'SYNTHETIC_SETTINGS_READ_FAILURE' }) }
          return reply(value)
        }
        return reply(await api[method](args))
      })
      try {
        await opener(f).emit('click')
        await until(f, () => reads === 1)
        const prematureSave = f.document.querySelector('#settings-save')
        assert.ok(!prematureSave || prematureSave.disabled, 'no enabled save before saved config is received')
        if (prematureSave) await prematureSave.emit('click')
        assert.deepEqual(writes, [], 'loading cannot submit fallback settings')
        assert.deepEqual(await store.getConfig(), before)
        if (scenario.startsWith('reopen-')) {
          await f.button('取消').emit('click')
          await store.setConfig({ python: 'synthetic-new-open-python' })
          await opener(f).emit('click')
          await until(f, () => Boolean(f.document.querySelector('#set-python')))
          assert.equal(f.document.querySelector('#set-python').value, 'synthetic-new-open-python')
          gate.resolve()
          await f.settle()
          assert.equal(f.document.querySelector('#set-python').value, 'synthetic-new-open-python', 'old success/error cannot affect the new form')
          assert.doesNotMatch(f.toast.textContent, /SYNTHETIC_SETTINGS_READ_FAILURE/)
          return
        }
        gate.resolve()
        if (scenario === 'failed') {
          await until(f, () => f.document.textContent.includes('SYNTHETIC_SETTINGS_READ_FAILURE'))
          assert.equal(f.document.querySelector('#settings-save'), null)
          assert.deepEqual(await store.getConfig(), before)
          await f.button('重试读取').emit('click')
        }
        await until(f, () => Boolean(f.document.querySelector('#set-python')))
        const field = f.document.querySelectorAll('.field').find(node => node.querySelector('label')?.textContent === 'PDF 存储方式')
        const select = field.querySelector('select')
        select.value = 'copy'; await select.emit('change')
        await f.document.querySelector('#settings-save').emit('click')
        await f.settle()
        const after = await store.getConfig()
        assert.equal(after.storage, 'copy')
        for (const key of ['python', 'network', 'topics']) assert.deepEqual(after[key], before[key], key + ' survives ordinary preference save')
        assert.deepEqual(JSON.parse(await readFile(store.CONFIG_FILE, 'utf8')), after)
        const code = `import assert from 'node:assert/strict';import{getConfig}from ${JSON.stringify(new URL('../../lib/store.js', import.meta.url).href)};const c=await getConfig();assert.equal(c.storage,'copy');assert.equal(c.python,${JSON.stringify(before.python)});assert.deepEqual(c.topics,${JSON.stringify(before.topics)});assert.deepEqual(c.network,${JSON.stringify(before.network)})`
        const cold = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...childEnvironment({}), DSH_PAPER_WORKBENCH_DATA: store.DATA_ROOT, PYTHONUTF8: '1', PB_FORCE_SYNTH_SAMPLE: '1', PADDLE_OCR_TOKEN: '' }, encoding: 'utf8', windowsHide: true, timeout: 10000 })
        assert.equal(cold.status, 0, cold.stderr)
        assert.match(f.toast.textContent, /设置已保存/)
      } finally { gate.resolve(); f.dispose() }
    })
  }

  for (const mode of ['local', 'session']) {
    for (const action of ['让 agent 读', '问文献库', '问笔记库']) {
      for (const draft of ['', 'Existing user draft']) {
        await check(`standalone ${mode} study draft: ${action}, existing=${Boolean(draft)}`, async () => {
          const f = await studyFixture(fixture, mode, action === '问笔记库')
          try {
            await f.open()
            await f.button('在线检索').emit('click'); await f.settle()
            f.api.state.chat.draft = draft
            vm.runInContext('render(true)', f.context)
            const messages = plain(f.api.state.chat.messages)
            await f.button(action).emit('click'); await f.settle()
            const expected = action === '让 agent 读'
              ? '帮我查找并研读这篇论文：Synthetic study paper（DOI 10.1234/synthetic-study），提炼研究动机、方法设计与核心结论。'
              : action === '问文献库'
                ? '请在当前工作台文献库中梳理与「论文」相关的已有工作、方法差异与研究空白。'
                : vm.runInContext("P.vaultSearch('论文')", f.context)
            const input = f.document.getElementById('chat-input')
            assert.ok(input, 'current composer is visible')
            assert.equal(input.value, draft + (draft ? '\n\n' : '') + expected, 'actual draft contains the complete chosen target')
            if (draft) assert.ok(input.value.startsWith(draft + '\n\n'), 'existing draft is retained before the insertion')
            assert.equal(input.value, f.api.state.chat.draft)
            assert.match(f.toast.textContent, /已写入/)
            assert.deepEqual(plain(f.api.state.chat.messages), messages)
            assert.equal(f.requests.some(request => request.url.endsWith('/api/session.ask') || request.url.endsWith('/ai/chat')), false)
            assert.equal(f.messages.length, 0, 'top-level page needs no parent message')
          } finally { f.dispose() }
        })
      }
    }
  }
  for (const reason of ['missing', 'changed', 'focus-changed']) {
    await check('standalone rejected draft delivery retains text: ' + reason, async () => {
      const f = await studyFixture(fixture, 'local')
      try {
        await f.open(); await f.button('在线检索').emit('click'); await f.settle()
        f.api.state.chat.draft = 'Keep this draft'
        vm.runInContext('render(true)', f.context)
        const lookup = f.document.getElementById.bind(f.document)
        f.document.getElementById = id => {
          if (id !== 'chat-input') return lookup(id)
          if (reason === 'missing') return null
          if (reason === 'changed') f.api.state.chats.activeId = 'synthetic-changed-target'
          const input = lookup(id)
          if (reason === 'focus-changed' && input) input.focus = () => { f.api.state.chats.activeId = 'synthetic-changed-on-focus' }
          return input
        }
        await f.button('让 agent 读').emit('click')
        assert.equal(f.api.state.chat.draft, 'Keep this draft')
        assert.equal(lookup('chat-input').value, 'Keep this draft')
        assert.doesNotMatch(f.toast.textContent, /已写入/)
        assert.match(f.toast.textContent, /未写入|无法写入|已变化/)
      } finally { f.dispose() }
    })
  }
  await check('native study keeps paper-ask receipt and general scope', async () => {
    const f = await studyFixture(fixture, 'native')
    try {
      await f.open(); await f.button('在线检索').emit('click'); await f.settle()
      await f.receive({ type: 'native-state', available: true, open: true, conversationId: 'synthetic-native' })
      await f.button('让 agent 读').emit('click')
      const sent = f.messages.filter(message => message.data.type === 'paper-ask')
      assert.equal(sent.length, 1); assert.equal(sent[0].data.scope, 'general')
      assert.equal(sent[0].data.paperId, null)
      assert.doesNotMatch(f.toast.textContent, /已写入/)
      await f.receive({ type: 'paper-result', requestId: sent[0].data.requestId, ok: true, message: 'synthetic host receipt' })
      assert.equal(f.toast.textContent, 'synthetic host receipt')
    } finally { f.dispose() }
  })
}

async function studyFixture(fixture, mode, vault = false) {
  const f = await fixture(mode === 'native' ? '?embed=1&native=1' : '', async url => {
    const method = url.split('/api/')[1]
    if (url.startsWith('/paper-workbench/session/follow')) return { ok: true, headers: { get: () => 'text/event-stream' }, body: { getReader: () => ({ read: async () => ({ done: true }) }) } }
    if (method === 'health') return reply({ phase: 'p3', session: { available: mode === 'session' }, ai: { adhoc: true }, obsidian: { enabled: vault, available: vault } })
    if (method === 'search.latest') return reply({ items: [{ title: 'Synthetic study paper', doi: '10.1234/synthetic-study', source: 'arxiv' }], hasMore: false })
    if (['session.snapshot', 'history.record'].includes(method)) return reply({ frames: [] })
  })
  if (mode !== 'native') { f.window.parent = f.window; f.window.postMessage = data => f.messages.push({ data: plain(data) }) }
  return f
}
