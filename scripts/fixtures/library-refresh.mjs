import assert from 'node:assert/strict'
import { readColdLibrary } from './cold-library.mjs'

export async function checkLibraryRefresh(check, fixture, store, api, response) {
  for (const mode of ['serial', 'current', 'other', 'save-error', 'old-error', 'refresh-error']) {
    await check('library category survives refresh ordering: ' + mode, async () => {
      const a = { id: 'refresh-a-' + mode, title: 'Reader A ' + mode, topics: ['Alpha-' + mode], status: 'unread' }
      const b = { id: 'refresh-b-' + mode, title: 'Reader B ' + mode, topics: ['Beta-' + mode], status: 'read' }
      const neighbor = { id: 'refresh-c-' + mode, title: 'Neighbor ' + mode, topics: ['Gamma-' + mode], status: 'reading' }
      const papers = [a, b, neighbor]
      for (const paper of papers) await store.addPaper({ ...paper, pageCount: 6 })
      const target = mode === 'other' ? b : a
      const category = 'Reclassified-' + mode
      const saved = mode !== 'save-error'
      const expected = saved ? category : target.topics[0]
      let release, held, lists = 0
      const delayed = new Promise(resolve => { release = resolve })
      const f = await fixture(undefined, async (url, init) => {
        const method = url.split('/api/')[1]
        if (!['library.list', 'library.get', 'library.update', 'history.record'].includes(method)) return
        const args = JSON.parse(init.body)
        if (mode === 'save-error' && args.patch?.topics) throw new Error('保存失败测试')
        const result = await api[method](args)
        if (method === 'library.list') {
          lists++
          if (lists === 2 && mode !== 'serial') {
            // Hold the actual post-reading snapshot, not the start of the RPC.
            held = result.items.find(paper => paper.id === target.id)
            await delayed
            if (mode === 'old-error') throw new Error('过期刷新失败')
          } else if (lists === 3 && mode === 'refresh-error') throw new Error('最新刷新失败')
        }
        return response(result)
      })
      const wait = async ready => {
        const deadline = Date.now() + 10000
        while (!ready()) {
          assert.ok(Date.now() < deadline, 'library request did not reach the expected stage')
          await f.settle()
        }
      }
      const classify = id => f.document.querySelector('[data-classify-paper="' + id + '"]')
      try {
        await wait(() => f.api.state.papers.some(paper => paper.id === a.id))
        await f.button('全部展开').emit('click')
        const opening = classify(a.id).closest('.paper-row').emit('click')
        if (mode === 'serial') await opening
        else {
          await wait(() => held)
          assert.deepEqual(held.topics, target.topics)
        }
        await classify(target.id).emit('click')
        const input = f.document.querySelector('#paper-category-input')
        input.value = category
        await input.emit('input')
        await f.document.querySelector('#paper-category-save').emit('click')
        if (saved) {
          assert.equal(f.document.querySelector('#paper-category-input'), null)
          assert.equal(lists, 3)
          assert.equal(classify(target.id).closest('.topic').querySelector('.topic-title span').textContent, '▾ ' + category)
        } else {
          assert.match(f.document.querySelector('[role="alert"]').textContent, /保存失败测试/)
          assert.equal(f.document.querySelector('#paper-category-input').value, category)
          await f.button('关闭').emit('click')
          assert.equal(lists, 2)
        }
        release()
        await opening
        await f.settle()
        await assert.rejects(api['library.update']({ id: target.id, patch: { srcPath: 'blocked' } }), /不允许/)
        const cold = readColdLibrary(store, papers)
        for (const [i, paper] of papers.entries()) {
          const { meta } = await api['library.get']({ id: paper.id })
          assert.deepEqual(cold[i].meta, meta)
          assert.deepEqual(meta.topics, paper === target ? [expected] : paper.topics)
          assert.equal(meta.status, paper === a ? 'reading' : paper.status)
          assert.equal(meta.title, paper.title)
        }
        const state = f.api.state
        assert.equal(state.current.meta.id, a.id)
        assert.equal(state.current.meta.status, 'reading')
        assert.equal(f.document.querySelector('.topbar .title').textContent, a.title)
        assert.equal(f.document.querySelector('.paper-row.active').getAttribute('title'), a.title)
        assert.equal(classify(target.id).closest('.topic').querySelector('.topic-title span').textContent, '▾ ' + expected)
        assert.equal(state.current.meta.topics[0], cold[0].meta.topics[0])
        assert.ok(state.topics.some(topic => topic.name === expected))
        if (saved) assert.ok(!state.topics.some(topic => topic.name === target.topics[0]))
        if (mode === 'refresh-error') assert.match(f.toast.textContent, /最新刷新失败/)
        else assert.equal(f.toast.textContent, '')
        const search = f.document.querySelector('.side-search input')
        search.value = expected
        await search.emit('input')
        assert.deepEqual(f.document.querySelectorAll('.paper-title').map(node => node.textContent), [target.title])
        await classify(target.id).emit('click')
        assert.equal(f.document.querySelector('#paper-category-input').value, expected)
      } finally {
        release()
        f.dispose()
      }
    })
  }
}
