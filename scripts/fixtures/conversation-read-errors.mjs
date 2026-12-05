import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { spawnSync } from 'node:child_process'

// Real RPC/store boundaries; only a single chats.json read is faulted.
export async function checkConversationReadErrors(test, store) {
  const host = await import('../../lib/index.js')
  const api = host.createApi()
  const sessions = []
  host.setSessionRuntime({ sessionController: { async create(request) { sessions.push(request.sessionId); return {} } } })
  const a = await api['conv.create']({ title: 'Historical alpha', paperIds: ['paper-alpha'] })
  const b = await api['conv.create']({ title: 'Historical beta', paperIds: ['paper-beta'] })
  await store.updateConversation(a.id, { sessionId: 'history-alpha' })
  const attached = await store.attachToConversation(a.id, { name: 'history.txt', data: Buffer.from('historical attachment') })
  const before = await fs.readFile(store.CHATS_FILE)
  const expected = await store.listConversations()
  const mutations = [
    ['RPC create', () => api['conv.create']({ title: 'Must not replace history' })],
    ['update', () => store.updateConversation(a.id, { title: 'Must not change' })],
    ['remove', () => store.removeConversation(a.id)],
    ['active', () => store.setActiveConversation(b.id)],
    ['attach', () => store.attachToConversation(a.id, { name: 'rejected.txt', data: Buffer.from('rejected') })],
    ['detach', () => store.detachFromConversation(a.id, attached.attachment.path)],
  ]
  for (const [name, mutate] of mutations) {
    await test('chats read EIO rejects ' + name + ' without changing history or attachments', async () => {
      await fs.writeFile(store.CHATS_FILE, before)
      const read = fs.readFile
      const fault = Object.assign(new Error('SYNTHETIC_CHATS_EIO'), { code: 'EIO' })
      let injected = 0
      fs.readFile = async (file, ...args) => {
        if (String(file) === store.CHATS_FILE && injected++ === 0) throw fault
        return read(file, ...args)
      }
      try { await assert.rejects(mutate(), /读取对话索引失败.*SYNTHETIC_CHATS_EIO/) }
      finally { fs.readFile = read }
      assert.ok(injected > 0)
      assert.deepEqual(await fs.readFile(store.CHATS_FILE), before)
      assert.deepEqual(await store.listConversations(), expected)
      assert.equal(await fs.readFile(attached.attachment.path, 'utf8'), 'historical attachment')
      await api['session.prepare']({ conversationId: a.id })
      assert.equal(sessions.at(-1), 'history-alpha')
    })
  }
  await fs.writeFile(store.CHATS_FILE, before)
  await test('a fresh process restores the exact registry and historical session alias', async () => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import * as store from ${JSON.stringify(new URL('../../lib/store.js', import.meta.url).href)};
      import * as host from ${JSON.stringify(new URL('../../lib/index.js', import.meta.url).href)};
      assert.deepEqual(await store.listConversations(), ${JSON.stringify(expected)});
      const sessions = [];
      host.setSessionRuntime({sessionController:{async create(req){sessions.push(req.sessionId);return {}}}});
      await host.createApi()['session.prepare']({conversationId:${JSON.stringify(a.id)}});
      assert.deepEqual(sessions, ['history-alpha']);
    `], { env: process.env, encoding: 'utf8', windowsHide: true, timeout: 15000 })
    assert.equal(child.status, 0, child.stderr || child.error?.message)
  })
  await test('malformed registry rejects create and retains its original bytes', async () => {
    const broken = Buffer.from('{ invalid registry')
    await fs.writeFile(store.CHATS_FILE, broken)
    try {
      await assert.rejects(api['conv.create']({ title: 'Must not overwrite invalid JSON' }), /读取对话索引失败/)
      assert.deepEqual(await fs.readFile(store.CHATS_FILE), broken)
    } finally { await fs.writeFile(store.CHATS_FILE, before) }
  })
  await test('reloaded store modules share the conversation mutation queue', async () => {
    const reloaded = await import('../../lib/store.js?conversation-read-regression')
    const created = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      (index % 2 ? store : reloaded).createConversation({ title: 'Concurrent ' + index })))
    const data = await store.listConversations()
    assert.equal(data.items.length, expected.items.length + created.length)
    for (const item of [...expected.items, ...created]) assert.ok(data.items.some(next => next.id === item.id))
    const bytes = await fs.readFile(store.CHATS_FILE)
    await assert.rejects(api['conv.update']({ id: 'c-unknown', title: 'Rejected' }), /对话不存在/)
    assert.deepEqual(await fs.readFile(store.CHATS_FILE), bytes)
  })
  host.setSessionRuntime(null)
}
