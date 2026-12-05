/** #105: public settings API + original UI events, synthetic provider responses only. */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import net from 'node:net'

// Re-exec with a system-only environment before importing any application module.
if (process.env.PB_TOPICS_ISOLATED !== '1') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-settings-topics-'))
  const env = { PB_TOPICS_ISOLATED: '1', DSH_PAPER_WORKBENCH_DATA: path.join(root, 'data'), PADDLE_OCR_TOKEN: '' }
  for (const key of ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) {
    env[key] = path.join(root, key)
    await fs.mkdir(env[key], { recursive: true })
  }
  try {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { env, stdio: 'inherit', windowsHide: true })
    if (child.error) throw child.error
    process.exitCode = child.status ?? 1
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
} else {
  let networkAttempts = 0
  const denyNetwork = () => { networkAttempts++; throw new Error('Settings regression forbids external requests') }
  globalThis.fetch = async () => denyNetwork()
  net.Socket.prototype.connect = denyNetwork
  const store = await import('../lib/store.js')
  const { createApi } = await import('../lib/index.js')
  const arxiv = await import('../lib/arxiv.js')
  const api = createApi()
  const save = topics => api['settings.set']({ patch: { topics } })

  async function consistent(reply, expected) {
    const configs = [reply.config, (await api['settings.get']()).config,
      JSON.parse(await fs.readFile(store.CONFIG_FILE, 'utf8')), freshRead()]
    for (const config of configs) {
      assert.deepEqual(config.topics.customKeywords, expected)
      assert.deepEqual(config.topics.custom, expected)
    }
  }

  function childRun(code, dataRoot = store.DATA_ROOT) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, DSH_PAPER_WORKBENCH_DATA: dataRoot }, encoding: 'utf8', windowsHide: true,
    })
    assert.equal(child.status, 0, child.stderr || child.stdout)
    return JSON.parse(child.stdout.trim())
  }

  function freshRead() {
    return childRun(`const {createApi} = await import(${JSON.stringify(new URL('../lib/index.js', import.meta.url).href)}); console.log(JSON.stringify((await createApi()['settings.get']()).config))`)
  }

  await test('explicit topics keyword patches replace, clear and preserve committed values', async t => {
    await t.test('original settings UI events agree with API, disk, reopen and new process', uiRegression)
    for (const key of ['custom', 'customKeywords']) {
      for (const next of [['KV cache', '量子纠错'], []]) {
        await t.test(`${key} replaces an existing canonical set with ${JSON.stringify(next)}`, async () => {
          await save({ customKeywords: ['surface code'] })
          await consistent(await save({ [key]: next }), next)
        })
      }
    }
    await t.test('both keys: explicit canonical wins, including an empty canonical array', async () => {
      for (const customKeywords of [['canonical value'], []]) {
        await consistent(await save({ customKeywords, custom: ['legacy value'] }), customKeywords)
      }
      // Canonical snapshot consumers retain their original normalization precedence.
      assert.deepEqual(arxiv.normalizeTopicsConfig({ customKeywords: [], custom: ['stale'] }).customKeywords, [])
    })
    await t.test('undefined canonical permits an explicit legacy patch', async () => {
      await save({ customKeywords: ['old'] })
      await consistent(await save({ customKeywords: undefined, custom: ['new'] }), ['new'])
    })
    await t.test('omitted keywords survive feedSource, items and unrelated settings patches', async () => {
      await save({ customKeywords: ['retain me'] })
      await consistent(await save({ feedSource: 'both' }), ['retain me'])
      await consistent(await save({ items: [] }), ['retain me'])
      await consistent(await api['settings.set']({ patch: { storage: 'link' } }), ['retain me'])
    })
    await t.test('legacy-only and conflicting historical config migrate without stale alias resurrection', async () => {
      for (const topics of [
        { custom: ['legacy old'] },
        { customKeywords: ['canonical old'] },
        { customKeywords: ['canonical old'], custom: ['stale alias'] },
      ]) {
        const root = await fs.mkdtemp(path.join(process.env.TEMP, 'history-'))
        await fs.writeFile(path.join(root, 'config.json'), JSON.stringify({ topics, obsidian: { enabled: false } }))
        const result = childRun(`
          const {createApi} = await import(${JSON.stringify(new URL('../lib/index.js', import.meta.url).href)});
          const api = createApi();
          const retained = await api['settings.set']({patch:{topics:{feedSource:'both'}}});
          const changed = await api['settings.set']({patch:{topics:{custom:['new legacy']}}});
          const cleared = await api['settings.set']({patch:{topics:{custom:[]}}});
          console.log(JSON.stringify({retained:retained.config.topics,changed:changed.config.topics,cleared:cleared.config.topics}));
        `, root)
        assert.deepEqual(result.retained.customKeywords, topics.customKeywords ?? topics.custom)
        assert.deepEqual(result.changed.customKeywords, ['new legacy'])
        assert.deepEqual(result.cleared.customKeywords, [])
      }
    })
    await t.test('concurrent legacy keywords and feedSource keep both patches in either order', async () => {
      const other = (await import('../lib/index.js?topics-regression')).createApi()
      for (const reverse of [false, true]) {
        await save({ customKeywords: ['old'], feedSource: 'arxiv' })
        const calls = [() => save({ custom: ['queued'] }), () => other['settings.set']({ patch: { topics: { feedSource: 'both' } } })]
        await Promise.all((reverse ? calls.reverse() : calls).map(call => call()))
        const reply = await api['settings.get']()
        assert.equal(reply.config.topics.feedSource, 'both')
        await consistent(reply, ['queued'])
      }
    })
    await t.test('original search.latest builds new provider queries and removes cleared keyword tasks', async () => {
      const queries = []
      const search = createApi({ fetchTopicFeed: options => arxiv.fetchTopicFeedPage({ ...options, fetchImpl: async url => {
        queries.push(new URL(url))
        const isOpenAlex = new URL(url).hostname.includes('openalex')
        return { ok: true, text: async () => isOpenAlex ? JSON.stringify({ results: [], meta: { count: 0 } }) : '<feed xmlns="http://www.w3.org/2005/Atom"></feed>' }
      } }) })
      await save({ items: [], customKeywords: ['surface code'], feedSource: 'both' })
      await save({ custom: ['KV cache', '量子纠错'] })
      const feed = await search['search.latest']({ limit: 10 })
      assert.deepEqual(feed.topics.map(topic => topic.id).sort(), ['custom:KV cache', 'custom:量子纠错'].sort())
      assert.equal(feed.partialErrors.length, 0)
      for (const host of ['export.arxiv.org', 'api.openalex.org']) {
        const provider = queries.filter(url => url.hostname === host).map(url => decodeURIComponent(url.search))
        assert.ok(provider.some(query => query.includes('KV cache')), host + ' must use replacement')
        assert.ok(provider.some(query => query.includes('量子纠错')), host + ' must use additional word')
        assert.ok(provider.every(query => !query.includes('surface code')))
      }
      queries.length = 0
      await save({ custom: [] })
      const cleared = await search['search.latest']({ limit: 10 })
      assert.deepEqual(cleared.topics, [])
      assert.deepEqual(queries, [], 'no cleared keyword provider tasks')
    })
    async function uiRegression() {
      // Reuse only the existing platform fixture; execute the entire unmodified app.
      const original = await fs.readFile(new URL('./test-reader-bridge.mjs', import.meta.url), 'utf8')
      assert.ok(original.includes('\nlet passed = 0'))
      const fixtureSource = original.split('\nlet passed = 0')[0].replace(
        "new URL('../assets/app/app.js', import.meta.url)",
        `new URL(${JSON.stringify(new URL('../assets/app/app.js', import.meta.url).href)})`,
      ) + '\nexport { fixture }'
      const { fixture } = await import('data:text/javascript;base64,' + Buffer.from(fixtureSource).toString('base64'))
      const requests = []
      const f = await fixture('?embed=1&native=1', async (url, init) => {
        const method = url.split('/api/')[1]
        if (method === 'doctor.run') return { ok: true, json: async () => ({ ok: true, value: { checks: [], status: 'ok' } }) }
        if (!['settings.get', 'settings.set', 'ai.settings.get', 'ai.settings.set', 'search.topics'].includes(method)) return undefined
        const args = init.body ? JSON.parse(init.body) : {}
        requests.push({ method, args })
        try {
          const value = await api[method](args)
          return { ok: true, json: async () => ({ ok: true, value }) }
        }
        catch (error) { return { ok: true, status: 500, json: async () => ({ ok: false, error: error instanceof Error ? error.message : String(error) }) } }
      })
      // This is the first test: no settings write has normalized the fresh config yet.
      for (const [input, expected] of [
        ['surface code', ['surface code']],
        ['surface code, KV cache', ['surface code', 'KV cache']],
        ['KV cache', ['KV cache']],
        ['KV cache, 量子纠错， graph learning', ['KV cache', '量子纠错', 'graph learning']],
        ['', []],
      ]) {
        f.api.openSettings(); await f.settle()
        const field = f.document.getElementById('topics-custom')
        field.value = input
        await field.emit('input')
        await f.document.getElementById('settings-save').emit('click')
        await f.settle()
        const request = requests.findLast(request => request.method === 'settings.set')
        assert.deepEqual(request.args.patch.topics.custom, expected, 'real UI submits legacy key')
        assert.equal(f.toast.textContent, '设置已保存')
        assert.equal(f.document.getElementById('settings-save'), null, 'successful dialog closes')
        await consistent(await api['settings.get'](), expected)
        f.api.openSettings(); await f.settle()
        assert.equal(f.document.getElementById('topics-custom').value, expected.join(', '))
        await f.button('取消').emit('click')
      }
      // The real API must reject failed persistence, with no UI success or partial commit.
      const before = await api['settings.get']()
      f.api.openSettings(); await f.settle()
      const field = f.document.getElementById('topics-custom')
      field.value = 'must not commit'; await field.emit('input')
      const rename = fs.rename
      fs.rename = async (from, to) => { if (to === store.CONFIG_FILE) throw new Error('SYNTHETIC_TOPICS_WRITE_FAILURE'); return rename(from, to) }
      try { await f.document.getElementById('settings-save').emit('click') } finally { fs.rename = rename }
      assert.match(f.toast.textContent, /设置保存失败.*SYNTHETIC_TOPICS_WRITE_FAILURE/)
      assert.ok(f.document.getElementById('settings-save'), 'failed dialog stays open')
      assert.deepEqual((await api['settings.get']()).config, before.config)
      await consistent(before, [])
    }
    assert.equal(networkAttempts, 0)
    console.log('External network attempts: ' + networkAttempts)
    await store.closeDb()
  })
}
