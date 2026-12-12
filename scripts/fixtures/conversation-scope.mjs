import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

const reply = value => ({ ok: true, json: async () => ({ ok: true, value }) })
const wait = async predicate => {
  for (let i = 0; i < 600; i++) { if (predicate()) return; await delay(5) }
  throw new Error('Conversation scope fixture timed out')
}
const ids = f => Array.from(f.document.querySelectorAll('.conv-chip'), n => n.getAttribute('title')).filter(id => id?.startsWith('scope-'))
const remove = (f, id) => {
  const chip = f.document.querySelectorAll('.conv-chip').find(n => n.getAttribute('title') === id)
  assert.ok(chip, 'visible paper chip: ' + id)
  return chip.querySelector('button').emit('click')
}
const add = async (f, id) => {
  await f.button('＋ 论文').emit('click')
  const button = f.document.querySelectorAll('.picker-item').find(n => n.textContent.includes(id))
  assert.ok(button, 'visible picker paper: ' + id)
  await button.emit('click')
}

// Run the unchanged application handlers and production RPC/store queue. Only
// transport delivery is delayed; the first mutation has already reached disk.
export async function checkConversationScope(check, fixture, store, api, setSessionRuntime) {
  const papers = ['scope-a', 'scope-b', 'scope-c']
  for (const id of papers) await store.addPaper({ id, title: id, status: 'reading' })
  const neighbor = await api['conv.create']({ title: 'Scope neighbor', paperIds: ['scope-c'] })
  const neighborBefore = await store.getConversation(neighbor.id)
  const metaBefore = await fs.readFile(store.paperFile('scope-c', 'meta.json'), 'utf8')
  await store.mergeTrans('scope-c', { entries: { 'scope-neighbor': { zh: '保留邻篇译文' } } })
  const prompts = []
  setSessionRuntime({ sessionController: { create: async () => ({}), prompt: async req => { prompts.push(req) }, follow: async function* () {} } })
  try {
    for (const pages of [1, 2]) for (const delayAt of ['update', 'list']) for (const order of [papers.slice(0, 2), papers.slice(0, 2).reverse()]) {
      await check(`scope ${pages} page(s), delayed ${delayAt}, ${order.join(' then ')}`, async () => {
        const conv = await api['conv.create']({ title: 'Overlapping scope', paperIds: papers.slice(0, 2) })
        const attached = await api['conv.attach']({ id: conv.id, name: 'scope.txt', dataBase64: Buffer.from('Keep attachment bytes').toString('base64') })
        const file = attached.attachment.path
        let release, markReady, mutations = 0, held = false
        const gate = new Promise(resolve => { release = resolve })
        const ready = new Promise(resolve => { markReady = resolve })
        const requests = []
        const fixtures = []
        const create = async firstPage => {
          const f = await fixture('', async (url, init = {}) => {
            if (url.includes('/session/follow')) return { ok: true, headers: { get: () => 'text/event-stream' }, body: { getReader: () => ({ read: async () => ({ done: true }) }) } }
            const method = String(url).split('/api/')[1], args = init.body ? JSON.parse(init.body) : {}
            if (method === 'library.list') return reply({ items: papers.map(id => ({ id, title: id, status: 'reading' })), topics: [] })
            if (!method?.startsWith('conv.') && method !== 'session.ask') return
            requests.push({ method, args })
            if (method === 'conv.update') mutations++
            const value = await api[method](args)
            if (firstPage && !held && ((delayAt === 'update' && method === 'conv.update') || (delayAt === 'list' && method === 'conv.list' && mutations === 1))) {
              held = true
              markReady(value)
              await gate
            }
            return reply(value)
          })
          fixtures.push(f)
          await wait(() => f.api.state.chats.activeId === conv.id && ids(f).length === 2)
          f.api.state.chatMode = 'session'; f.api.state.layout.chatOpen = true; f.api.render(true)
          return f
        }
        let pending
        try {
          const first = await create(true), second = pages === 2 ? await create(false) : first
          pending = remove(first, order[0])
          await ready
          assert.deepEqual((await store.getConversation(conv.id)).paperIds, [order[1]], 'first write committed before its response')
          await remove(second, order[1])
          // A second page has its own refresh generation. Refresh the first page
          // through a repeated real removal before releasing its stale list.
          if (pages === 2) await remove(first, order[1])
          release(); await pending
          for (const f of fixtures) {
            await f.settle()
            assert.deepEqual(ids(f), [], 'late responses cannot restore visible scope')
            assert.equal(f.api.state.chats.loading, false)
          }
          const expected = await store.getConversation(conv.id)
          assert.deepEqual(expected.paperIds, [])
          assert.equal(expected.sessionId, conv.sessionId)
          assert.equal(expected.attachments[0].path, file)
          assert.deepEqual(JSON.parse(await fs.readFile(store.CHATS_FILE, 'utf8')).items.find(c => c.id === conv.id).paperIds, [])
          await store.closeDb()
          assert.deepEqual((await api['conv.list']()).items.find(c => c.id === conv.id).paperIds, [], 'same-process reopen')
          assert.equal((await store.readTrans('scope-c')).entries['scope-neighbor'].zh, '保留邻篇译文', 'neighbor translation survives database reopen')
          const cold = spawnSync(process.execPath, ['--input-type=module', '-e', `const store=await import(${JSON.stringify(new URL('../../lib/store.js', import.meta.url).href)}); const db=await import(${JSON.stringify(new URL('../../lib/db.js', import.meta.url).href)});console.log(JSON.stringify({pid:process.pid,conv:await store.getConversation(${JSON.stringify(conv.id)}),trans:await store.readTrans('scope-c'),engine:db.dbInfo().engine}));await store.closeDb()`], { env: process.env, encoding: 'utf8', windowsHide: true, timeout: 20000 })
          assert.equal(cold.status, 0, cold.stderr)
          const reopened = JSON.parse(cold.stdout.trim())
          assert.notEqual(reopened.pid, process.pid)
          assert.deepEqual(reopened.conv, expected, 'independent PID restores exact scope, session and attachments')
          assert.equal(reopened.trans.entries['scope-neighbor'].zh, '保留邻篇译文')
          assert.equal(reopened.engine, process.env.PB_DB_ENGINE === 'json' ? 'json' : Number(process.versions.node.split('.')[0]) >= 22 ? 'sqlite' : 'json')
          const before = prompts.length
          const input = first.document.getElementById('chat-input')
          input.value = 'Describe current scope'; await input.emit('input'); await first.button('发送').emit('click')
          await wait(() => prompts.length > before)
          const text = prompts.at(-1).content.map(part => part.text).join('\n')
          assert.doesNotMatch(text, /id=scope-[ab]/)
          assert.ok(text.includes(file), 'next real session.ask retains attachment')
          assert.equal(requests.filter(r => r.method === 'conv.update').length, pages === 2 ? 3 : 2)
          assert.deepEqual(await store.getConversation(neighbor.id), neighborBefore)
          assert.equal(await fs.readFile(file, 'utf8'), 'Keep attachment bytes')
          assert.equal(await fs.readFile(store.paperFile('scope-c', 'meta.json'), 'utf8'), metaBefore)
        } finally {
          release(); if (pending) await pending
          for (const f of fixtures) { f.api.state.session.available = false; f.api.state.session.abort?.abort() }
        }
      })
    }
    await check('scope two pages mix add/remove, repeated actions and rejected writes recover', async () => {
      const conv = await api['conv.create']({ paperIds: ['scope-a', 'scope-b'] })
      let fail = false
      const make = () => fixture('', async (url, init = {}) => {
        const method = String(url).split('/api/')[1], args = init.body ? JSON.parse(init.body) : {}
        if (url.includes('/session/follow')) return { ok: true, body: { getReader: () => ({ read: async () => ({ done: true }) }) } }
        if (method === 'library.list') return reply({ items: papers.map(id => ({ id, title: id })), topics: [] })
        if (!method?.startsWith('conv.')) return
        if (fail && method === 'conv.update') return { ok: true, json: async () => ({ ok: false, error: 'Synthetic scope write unavailable' }) }
        return reply(await api[method](args))
      })
      const first = await make(), second = await make()
      try {
        for (const f of [first, second]) { await wait(() => f.api.state.chats.activeId === conv.id); f.api.state.chatMode = 'session'; f.api.state.layout.chatOpen = true; f.api.render(true) }
        await Promise.all([remove(first, 'scope-a'), add(second, 'scope-c')])
        await Promise.all([remove(first, 'scope-b'), remove(second, 'scope-b')])
        assert.deepEqual((await store.getConversation(conv.id)).paperIds, ['scope-c'])
        assert.deepEqual(ids(first), ['scope-c']); assert.deepEqual(ids(second), ['scope-c'])
        fail = true
        await remove(first, 'scope-c')
        assert.match(first.toast.textContent, /移除失败/)
        assert.deepEqual((await store.getConversation(conv.id)).paperIds, ['scope-c'])
        fail = false
        await remove(first, 'scope-c'); await remove(second, 'scope-c')
        await Promise.all([add(first, 'scope-c'), add(second, 'scope-c')])
        assert.deepEqual((await store.getConversation(conv.id)).paperIds, ['scope-c'])
        assert.deepEqual(ids(first), ['scope-c']); assert.deepEqual(ids(second), ['scope-c'])
      } finally { for (const f of [first, second]) { f.api.state.session.available = false; f.api.state.session.abort?.abort() } }
    })
  } finally { setSessionRuntime({}) }
}
