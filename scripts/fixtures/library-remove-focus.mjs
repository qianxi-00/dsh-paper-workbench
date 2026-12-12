import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { childEnvironment } from '../loop/env.mjs'

const reply = value => ({ ok: true, json: async () => ({ ok: true, value }) })
const gate = () => { let release; const promise = new Promise(resolve => { release = resolve }); return { promise, release } }

// Issue129's original public-API/DOM probe, with gates only at transport boundaries.
export async function checkLibraryRemoveFocus(check, fixture, store, api) {
  for (const scenario of ['stay', 'opened', 'loading', 'reopened', 'refresh-switch', 'failure', 'cancel']) {
    await check(`library removal keeps reader ownership and disk session: ${scenario}`, async () => {
      const a = { id: 'remove-a-' + scenario, title: 'Removal A ' + scenario, pageCount: 6, lastReadPage: 3, status: 'reading', topics: ['Removal group'], tags: [] }
      const b = { ...a, id: 'remove-b-' + scenario, title: 'Removal B ' + scenario }
      for (const meta of [a, b]) {
        await store.addPaper(meta)
        await store.writeNotes(meta.id, { highlights: [{ page: 3, text: 'Retained ' + meta.id }] })
      }
      const bNotes = await fs.readFile(store.paperFile(b.id, 'notes.json'), 'utf8')
      await api['ui.set']({ state: { paperId: null } })
      const removal = gate(), opening = gate(), refresh = gate()
      const calls = []
      let pending = 0, removed = false, refreshing = false, openHeld = false
      const f = await fixture(undefined, async (url, init = {}) => {
        const method = url.split('/api/')[1], args = JSON.parse(init.body || '{}')
        if (!['library.list', 'library.get', 'library.remove', 'library.update', 'ui.get', 'ui.set', 'trash.list', 'trash.restore'].includes(method)) return
        calls.push({ method, args }); pending++
        try {
          if (method === 'library.remove') {
            await removal.promise
            if (scenario === 'failure') throw new Error('合成移出失败，原文保留')
            const result = await api[method](args)
            removed = true
            return reply(result)
          }
          if (method === 'library.get' && args.id === b.id && scenario === 'loading') {
            openHeld = true
            await opening.promise
          }
          if (method === 'library.list' && removed && scenario === 'refresh-switch') {
            refreshing = true
            await refresh.promise
          }
          return reply(await api[method](args))
        } catch (error) { return { ok: true, json: async () => ({ ok: false, error: error.message }) } }
        finally { pending-- }
      })
      const until = async predicate => {
        const deadline = Date.now() + 5000
        do { await f.settle(); if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 1)) } while (Date.now() < deadline)
        throw new Error('removal fixture did not drain: ' + scenario)
      }
      const drain = () => until(() => !pending && !f.api.state.busy)
      await drain()
      await f.open(a.id); await drain()
      f.window.confirm = () => scenario !== 'cancel'
      const operation = f.button('移出').emit('click')
      await f.settle()
      const switchPaper = async id => {
        await f.button('全部展开').emit('click')
        const row = f.document.querySelectorAll('.paper-row').find(node => node.getAttribute('title') === (id === a.id ? a.title : b.title))
        assert.ok(row, 'real library row exists')
        return row.emit('click')
      }
      let seq = f.api.state.openSeq, observer, reader, writeStart = calls.length
      const observe = () => {
        seq = f.api.state.openSeq
        observer = new AbortController()
        // A newly attached B observer must survive the old A response.
        f.api.state.translateAbort = observer
        f.api.state.translateBusy = true
        reader = f.messages.filter(item => item.data.type === 'reader-state').at(-1)?.data
        writeStart = calls.length
      }
      if (['opened', 'loading', 'reopened', 'failure'].includes(scenario)) {
        const next = switchPaper(b.id)
        if (scenario === 'loading') {
          await until(() => openHeld)
          seq = f.api.state.openSeq
          removal.release(); await operation
          const completionSeq = f.api.state.openSeq
          opening.release(); await next
          assert.equal(completionSeq, seq, 'old response cannot invalidate the in-flight B open')
        } else {
          await next; await until(() => pending === 1 && !f.api.state.busy)
          if (scenario === 'reopened') { await switchPaper(a.id); await until(() => pending === 1 && !f.api.state.busy) }
          observe()
        }
      }
      if (scenario === 'refresh-switch') {
        removal.release()
        await until(() => refreshing)
        await switchPaper(b.id); await until(() => pending === 1 && !f.api.state.busy)
        observe()
        refresh.release()
      }
      removal.release()
      await operation; await drain()
      const expected = scenario === 'stay' ? null : ['cancel', 'reopened'].includes(scenario) ? a.id : b.id
      if (observer) assert.equal(calls.slice(writeStart).some(call => call.method === 'ui.set' && call.args.state.paperId === null), false, 'old completion never persists an empty focus over the new reader')
      await f.flushSave(); await drain()
      assert.equal(f.api.state.current?.meta.id ?? null, expected, 'completion keeps current reader')
      if (expected) {
        assert.equal(f.document.querySelector('.topbar .title').textContent, expected === a.id ? a.title : b.title)
        assert.equal(f.api.state.openSeq, seq, 'new opening generation retains ownership')
        assert.equal(JSON.parse(f.values.get('pb.session.v1')).paperId, expected)
        assert.equal((await api['ui.get']()).state.page, 3)
      }
      if (observer) {
        assert.equal(observer.signal.aborted, false, 'new reader observer stays attached')
        assert.equal(f.api.state.translateBusy, true)
        assert.deepEqual(f.messages.filter(item => item.data.type === 'reader-state').at(-1)?.data, reader)
      }
      assert.equal((await api['ui.get']()).state.paperId, expected, 'real ui persistence retains focus')
      const cold = spawnSync(process.execPath, ['--input-type=module', '-e',
        `import {createApi} from ${JSON.stringify(new URL('../../lib/index.js', import.meta.url).href)};const {closeDb}=await import(${JSON.stringify(new URL('../../lib/db.js', import.meta.url).href)});try{console.log(JSON.stringify((await createApi()['ui.get']()).state))}finally{closeDb()}`],
      { env: { ...childEnvironment({}), DSH_PAPER_WORKBENCH_DATA: store.DATA_ROOT, PYTHONUTF8: '1', PB_FORCE_SYNTH_SAMPLE: '1', PADDLE_OCR_TOKEN: '' }, encoding: 'utf8', windowsHide: true, timeout: 15000 })
      assert.equal(cold.status, 0, cold.stderr)
      assert.equal(JSON.parse(cold.stdout).paperId, expected, 'cold process reads the same focus')
      assert.equal(await fs.readFile(store.paperFile(b.id, 'notes.json'), 'utf8'), bNotes)
      if (['failure', 'cancel'].includes(scenario)) {
        assert.ok((await api['library.list']()).items.some(meta => meta.id === a.id))
        if (scenario === 'cancel') assert.equal(calls.some(call => call.method === 'library.remove'), false)
        else assert.match(f.toast.textContent, /移出失败：合成移出失败/)
      } else {
        assert.equal((await api['library.list']()).items.some(meta => meta.id === a.id), false)
        await assert.rejects(fs.stat(store.paperDir(a.id)), { code: 'ENOENT' })
        const trashed = (await api['trash.list']()).items.find(item => item.id === a.id)
        assert.ok(trashed, 'original A is really in trash')
        assert.equal(JSON.parse(await fs.readFile(path.join(store.TRASH_DIR, trashed.name, 'notes.json'), 'utf8')).highlights[0].text, 'Retained ' + a.id)
        await f.document.querySelector('[data-act="trash"]').emit('click'); await drain()
        const row = f.document.querySelectorAll('.trash-item').find(node => node.textContent.includes(a.title))?.querySelector('button')
        assert.ok(row, 'real recycle-bin restore button')
        await row.emit('click'); await drain()
        assert.deepEqual((await api['library.get']({ id: a.id })).meta.topics, a.topics)
        assert.ok(f.api.state.papers.some(meta => meta.id === a.id))
        assert.equal((await api['trash.list']()).items.some(item => item.id === a.id), false)
      }
    })
  }
}

// Standalone RED/GREEN reproduction uses the same platform fixture as the suite.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.ok(process.env.DSH_PAPER_WORKBENCH_DATA, 'set an isolated DSH_PAPER_WORKBENCH_DATA before importing storage')
  const original = await fs.readFile(new URL('../test-reader-bridge.mjs', import.meta.url), 'utf8')
  const prefix = original.split('\nlet passed = 0')[0]
    .replace("new URL('../assets/app/app.js', import.meta.url)", `new URL(${JSON.stringify(new URL('../../assets/app/app.js', import.meta.url).href)})`)
  const { fixture } = await import('data:text/javascript;base64,' + Buffer.from(prefix + '\nexport { fixture };').toString('base64'))
  const store = await import('../../lib/store.js')
  const { createApi } = await import('../../lib/index.js')
  const { closeDb } = await import('../../lib/db.js')
  let passed = 0, failed = 0
  try {
    await checkLibraryRemoveFocus(async (name, run) => {
      try { await run(); passed++; console.log('PASS ' + name) }
      catch (error) { failed++; console.error('FAIL ' + name, error) }
    }, fixture, store, createApi())
  } finally { closeDb() }
  console.log(`PASS ${passed} / FAIL ${failed}`)
  process.exitCode = failed ? 1 : 0
}
