import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import { dbInfo } from '../../lib/db.js'
import { childEnvironment } from '../loop/env.mjs'

const papers = ['highlights-a', 'highlights-b']
const [a, b] = papers
const initial = id => [1, 2].map(page => ({
  text: `${id} excerpt ${page}`, note: `${id} note ${page}`, page, color: 'yellow',
  rects: [{ x: 0.1, y: page / 10, w: 0.2, h: 0.02 }],
}))

async function tab(f, name) {
  await f.document.querySelector(`[data-tab="${name}"]`).emit('click')
  await f.settle()
}

// reader-page-highlight-mutation-stale-response-cross-paper (#338)
export async function checkPageHighlights(check, fixture, store, api, response) {
  const related = async id => ({ ...await api['annotations.list']({ id }), ...await api['studyNotes.list']({ id }) })
  const originals = new Map()
  for (const id of papers) {
    await store.addPaper({ id, title: id, pageCount: 2, hasText: true })
    await api['annotations.save']({ id, annotation: { id: `ann-${id}`, kind: 'comment', target: 'orig',
      paragraphKey: 'hash-one', quote: 'First', note: id, startOffset: 0, endOffset: 5, page: 1 } })
    await api['studyNotes.save']({ id, note: { id: `study-${id}`, title: id, markdown: id, page: 1 } })
    originals.set(id, await related(id))
  }

  for (const action of ['add', 'delete', 'edit', 'drawer-delete']) {
    const cases = ['success', 'failure', 'ABA success', 'ABA failure', 'retry']
    if (action === 'add' || action === 'edit') cases.push('switch before confirm', 'ABA before confirm')
    for (const scenario of cases) {
      await check(`page highlights (${dbInfo().engine}) ${action} ${scenario}`, async () => {
        for (const id of papers) await api['notes.save']({ id, highlights: initial(id) })
        const retry = scenario === 'retry'
        const fail = retry || scenario.endsWith('failure')
        const aba = scenario.startsWith('ABA')
        const writes = []
        let release
        const gate = new Promise(resolve => { release = resolve })
        const transport = async (url, init) => {
          const method = url.split('/api/')[1]
          if (method === 'library.get') return response(await api[method](JSON.parse(init.body)))
          if (method !== 'notes.save') return
          const args = JSON.parse(init.body)
          const first = writes.length === 0
          const result = save(api, store, response, args, first && fail)
          writes.push({ args, result })
          if (first) await gate
          return result
        }
        const f = await fixture('?embed=1&native=1', transport)
        await f.open(a)
        const switchPaper = async () => {
          await f.open(b)
          if (aba) await f.open(a)
        }
        if (scenario.endsWith('before confirm')) {
          release()
          await act(f, action, switchPaper)
          await Promise.all(writes.map(w => w.result))
          assert.equal(writes.length, 0, 'an old dialog must not submit to the newly opened paper')
          return
        }
        await act(f, action)
        assert.equal(writes.length, 1)
        assert.equal(writes[0].args.id, a)
        assert.equal((await writes[0].result).ok, !fail, 'only transport delivery is pending')
        const submitted = writes[0].args.highlights
        if (action === 'add') {
          assert.deepEqual(submitted.slice(0, 2), initial(a))
          assert.equal(submitted.length, 3)
          assert.deepEqual(submitted[2], { ...initial(a)[0], at: submitted[2].at, text: 'New excerpt', note: 'New note' })
        } else if (action === 'edit') {
          assert.deepEqual(submitted, [{ ...initial(a)[0], note: 'New note' }, initial(a)[1]])
        } else assert.deepEqual(submitted, initial(a).slice(1))
        const expected = { [a]: initial(a), [b]: initial(b) }
        if (!fail) expected[a] = submitted
        if (!retry) await switchPaper()
        const id = retry || aba ? a : b
        await tab(f, 'notes')
        assertCards(f, id, expected[id])
        const visible = f.document.querySelector('.highlight-item')
        const feedback = f.toast.textContent
        release()
        await f.settle()
        const after = f.document.querySelector('.highlight-item')
        const lateFeedback = f.toast.textContent
        if (retry) {
          assert.match(f.toast.textContent, /保存笔记失败.*synthetic commit failure/)
          assertCards(f, a, initial(a))
          assert.deepEqual((await api['notes.get']({ id: a })).highlights, initial(a))
          await act(f, action)
          expected[a] = writes[1].args.highlights
        } else {
          // Use the visible card for a real follow-up write, including after reopening A.
          const button = after.querySelectorAll('button').find(node => node.textContent === '删除')
          await button.emit('click')
          expected[id] = expected[id].slice(1)
        }
        assert.equal(writes.length, 2)
        assert.equal(writes[1].args.id, id)
        assert.equal((await writes[1].result).ok, true)
        await f.settle()
        if (retry && action === 'add') assert.equal(f.toast.textContent, '已保存高亮')
        if (retry && action === 'edit') assert.equal(f.toast.textContent, '已更新高亮备注')
        await tab(f, 'notes')
        const reopened = await fixture('?embed=1&native=1', transport)
        for (const key of papers) {
          const notes = await api['notes.get']({ id: key })
          assert.deepEqual(notes.highlights, expected[key])
          assert.deepEqual(JSON.parse(await fs.readFile(store.paperFile(key, 'notes.json'), 'utf8')), notes)
          assert.deepEqual(await related(key), originals.get(key))
          await reopened.open(key)
          await tab(reopened, 'notes')
          assertCards(reopened, key, expected[key])
        }
        assertCards(f, id, expected[id])
        coldRead([expected[a], expected[b]])
        if (!retry) {
          assert.equal(lateFeedback, feedback, 'late feedback')
          assert.ok(visible === after, 'late render')
        }
      })
    }
  }
}

function assertCards(f, id, expected) {
  assert.equal(f.api.state.current.meta.id, id)
  assert.deepEqual(structuredClone(f.api.state.current.notes.highlights), expected)
  const cards = f.document.querySelectorAll('.highlight-item')
  assert.deepEqual(cards.map(card => card.querySelector('.quote').textContent), expected.map(row => row.text))
  cards.forEach((card, i) => assert.ok(card.textContent.includes(`p.${expected[i].page} · ${expected[i].note}`)))
}

function coldRead(expected) {
  const engine = dbInfo().engine
  const cold = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createApi } from ${JSON.stringify(new URL('../../lib/index.js', import.meta.url).href)}
    import { dbInfo, closeDb } from ${JSON.stringify(new URL('../../lib/db.js', import.meta.url).href)}
    const api = createApi()
    const highlights = []
    for (const id of ${JSON.stringify(papers)}) highlights.push((await api['notes.get']({ id })).highlights)
    console.log(JSON.stringify({ engine: dbInfo().engine, highlights }))
    closeDb()
  `], { encoding: 'utf8', windowsHide: true, env: {
    ...childEnvironment({}), DSH_PAPER_WORKBENCH_DATA: process.env.DSH_PAPER_WORKBENCH_DATA,
    PB_DB_ENGINE: engine, PYTHONUTF8: '1', PB_FORCE_SYNTH_SAMPLE: '1', PADDLE_OCR_TOKEN: '',
  } })
  assert.equal(cold.status, 0, cold.stderr || cold.error?.message)
  assert.deepEqual(JSON.parse(cold.stdout), { engine, highlights: expected })
}

async function save(api, store, response, args, injectFailure) {
  const rename = fs.rename
  if (injectFailure) fs.rename = async (from, to) => {
    if (to === store.paperFile(a, 'notes.json')) throw new Error('synthetic commit failure')
    return rename(from, to)
  }
  try { return response(await api['notes.save'](args)) }
  catch (error) { return { ok: false, json: async () => ({ ok: false, error: error.message }) } }
  finally { if (injectFailure) fs.rename = rename }
}

async function act(f, action, beforeConfirm) {
  await tab(f, action === 'delete' ? 'notes' : 'page')
  if (action === 'add') {
    const page = f.document.querySelector('.page-wrap[data-page="1"]')
    page.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 800, right: 600, bottom: 800 })
    const span = f.document.createElement('span')
    span.textContent = 'New excerpt'
    page.querySelector('.pdf-text-layer').append(span)
    const rect = { left: 60, top: 80, width: 120, height: 16 }
    const range = { startContainer: span, endContainer: span, getClientRects: () => [rect],
      getBoundingClientRect: () => rect, intersectsNode: () => false }
    f.window.getSelection = () => ({ rangeCount: 1, anchorNode: span, focusNode: span,
      toString: () => span.textContent, getRangeAt: () => range })
    await f.document.emit('selectionchange')
    await f.document.emit('mouseup', { target: span })
    await f.button('高亮').emit('click')
    f.window.getSelection = () => null
  } else {
    const card = f.document.querySelector(action === 'delete' ? '.highlight-item' : '[data-comment-type="highlight"]')
    const label = action === 'edit' ? '编辑' : '删除'
    const button = card.querySelectorAll('button').find(node => node.textContent === label)
    // The edit handler awaits both the input dialog and the delayed response.
    void button.emit('click')
  }
  if (action === 'add' || action === 'edit') {
    const modal = f.document.querySelector('[data-input-modal]')
    const input = modal.querySelector('[data-field="note"]')
    input.value = 'New note'
    await input.emit('input')
    if (beforeConfirm) await beforeConfirm()
    await modal.querySelector('[data-modal-confirm]').emit('click')
  }
  await f.settle()
}
