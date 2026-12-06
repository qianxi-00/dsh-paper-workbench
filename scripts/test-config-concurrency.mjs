/** 配置读改写事务：真实 store/API、临时库；不启用 Obsidian 或外部服务。 */
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-config-race-'))
process.env.DSH_PAPER_WORKBENCH_DATA = root
process.env.PADDLE_OCR_TOKEN = ''
const originalFetch = globalThis.fetch
globalThis.fetch = async () => { throw new Error('配置回归禁止外网') }
const store = await import('../lib/store.js')
const reloaded = await import('../lib/store.js?config-race=reload')
const { createApi } = await import('../lib/index.js')
const api = createApi()
const otherApi = (await import('../lib/index.js?config-race=reload')).createApi()
const save = patch => api['settings.set']({ patch })

async function committed() {
  const config = await store.getConfig()
  assert.deepEqual(await reloaded.getConfig(), config, '重载实例共享已提交配置')
  assert.deepEqual(JSON.parse(await fsp.readFile(store.CONFIG_FILE, 'utf8')), config, '磁盘与共享缓存必须一致')
  assert.equal(config.obsidian.enabled, false, '夹具不能启用 Obsidian')
  return config
}

await test('配置并发保存保持局部 patch 和提交边界', async t => {
  try {
    await store.setConfig({ obsidian: { enabled: false } })

    await t.test('store 两个独立 patch 均成功后都保留', async () => {
      await store.setConfig({ storage: 'link', ui: { tab: 'library', zoom: 'fit-width' } })
      const replies = await Promise.all([
        store.setConfig({ storage: 'copy' }),
        store.setConfig({ ui: { zoom: 'fit-page' } }),
      ])
      assert.equal(replies.length, 2)
      const config = await committed()
      assert.equal(config.storage, 'copy')
      assert.deepEqual(config.ui, { tab: 'library', zoom: 'fit-page' })
    })

    await t.test('query-string 双实例共享同段读改写队列', async () => {
      await store.setConfig({ ui: { tab: 'library', zoom: 'fit-width' } })
      await Promise.all([
        store.setConfig({ ui: { tab: 'reader' } }),
        reloaded.setConfig({ ui: { zoom: 'fit-page' } }),
      ])
      assert.deepEqual((await committed()).ui, { tab: 'reader', zoom: 'fit-page' })
    })

    const cases = [
      { section: 'ocr', initial: { orient: false, unwarp: false }, a: { orient: true }, b: { unwarp: true }, want: { orient: true, unwarp: true } },
      { section: 'ai', initial: { concurrency: 10, temperature: 0.2 }, a: { temperature: 0.7 }, b: { concurrency: 23 }, want: { concurrency: 23, temperature: 0.7 } },
      { section: 'obsidian', initial: { enabled: false, syncStatus: true }, a: { syncStatus: false }, b: { enabled: false }, want: { enabled: false, syncStatus: false } },
      { section: 'network', initial: { mode: 'auto', proxyUrl: 'http://127.0.0.1:8764' }, a: { proxyUrl: 'http://127.0.0.1:8765' }, b: { mode: 'custom' }, want: { mode: 'custom', proxyUrl: 'http://127.0.0.1:8765' } },
      { section: 'topics', initial: { items: [], customKeywords: [], custom: [], subscribed: [], feedSource: 'arxiv' }, a: { customKeywords: ['config fixture'] }, b: { feedSource: 'openalex' }, want: { customKeywords: ['config fixture'], feedSource: 'openalex' } },
      { section: 'database', initial: { driver: 'sqlite', host: '127.0.0.1', user: '' }, a: { host: 'fixture.invalid' }, b: { user: 'fixture-user' }, want: { host: 'fixture.invalid', user: 'fixture-user' } },
    ]
    for (const { section, initial, a, b, want } of cases) {
      await t.test(`settings.set 并发更新 ${section} 不撤销同段其他字段`, async () => {
        await store.setConfig({ [section]: initial })
        await Promise.all([save({ [section]: a }), otherApi['settings.set']({ patch: { [section]: b } })])
        const config = await committed()
        for (const [key, value] of Object.entries(want)) assert.deepEqual(config[section][key], value, `${section}.${key}`)
      })
    }

    for (const reversed of [false, true]) {
      await t.test(`settings.set 与 ai.settings.set 混用（反向=${reversed}）`, async () => {
        await store.setConfig({ ai: { concurrency: 10, temperature: 0.2 } })
        const calls = [
          () => save({ ai: { temperature: 0.8 } }),
          () => otherApi['ai.settings.set']({ patch: { ai: { concurrency: 37 } } }),
        ]
        await Promise.all((reversed ? calls.reverse() : calls).map(call => call()))
        const config = await committed()
        assert.equal(config.ai.temperature, 0.8)
        assert.equal(config.ai.concurrency, 37)
      })
    }

    await t.test('store 与 API 混用时按最新值处理非法并发度的 fallback', async () => {
      await store.setConfig({ ai: { concurrency: 10, temperature: 0.2 } })
      await Promise.all([
        reloaded.setConfig({ ai: { concurrency: 31 } }),
        api['ai.settings.set']({ patch: { concurrency: 'invalid', temperature: 0.6 } }),
      ])
      const config = await committed()
      assert.equal(config.ai.concurrency, 31)
      assert.equal(config.ai.temperature, 0.6)
    })

    await t.test('写入尚未提交时排队的读取不能返回旧缓存', async () => {
      await store.setConfig({ storage: 'link' })
      const rename = fsp.rename
      let entered, release
      const started = new Promise(resolve => { entered = resolve })
      const gate = new Promise(resolve => { release = resolve })
      fsp.rename = async function (from, to) {
        if (to === store.CONFIG_FILE) {
          entered()
          await gate
        }
        return rename.call(this, from, to)
      }
      let pending
      try {
        pending = store.setConfig({ storage: 'copy' })
        await started
        assert.equal(JSON.parse(await fsp.readFile(store.CONFIG_FILE, 'utf8')).storage, 'link')
        const reading = reloaded.getConfig()
        release()
        await pending
        assert.equal((await reading).storage, 'copy')
        await committed()
      } finally {
        release()
        await pending?.catch(() => {})
        fsp.rename = rename
      }
    })

    for (const method of ['writeFile', 'rename']) {
      await t.test(`${method} 失败不发布候选缓存且后续请求能保存`, async () => {
        await store.setConfig({ storage: 'link', ui: { zoom: 'fit-width' } })
        const before = await committed()
        const original = fsp[method]
        const fault = Object.assign(new Error('SYNTHETIC_CONFIG_IO_FAILURE'), { code: method === 'writeFile' ? 'ENOSPC' : 'EACCES' })
        fsp[method] = async function (file, ...args) {
          if (String(file).startsWith(store.CONFIG_FILE + '.tmp-')) throw fault
          return original.call(this, file, ...args)
        }
        try {
          await assert.rejects(save({ storage: 'copy' }), error => error === fault)
          assert.deepEqual(await committed(), before, '失败后只能看到已提交配置')
        } finally {
          fsp[method] = original
        }
        await otherApi['settings.set']({ patch: { ui: { zoom: 'fit-page' } } })
        const after = await committed()
        assert.equal(after.storage, 'link', '失败的候选 patch 不能被后续保存复活')
        assert.equal(after.ui.zoom, 'fit-page')
      })
    }

    await t.test('规范化失败不写盘且不会阻塞后续配置', async () => {
      const before = await committed()
      await assert.rejects(save({ database: { tablePrefix: 'invalid-prefix!' } }), /表前缀不合法/)
      assert.deepEqual(await committed(), before)
      await save({ storage: 'copy' })
      assert.equal((await committed()).storage, 'copy')
    })

    await t.test('并发的空值保留与显式清除不能复活凭据，API 始终脱敏', async () => {
      const secretKey = 'pass' + 'word'
      const token = ['fixture', 'ocr', 'value'].join('-')
      const dbSecret = ['fixture', 'db', 'value'].join('-')
      const proxySecret = ['fixture', 'proxy', 'value'].join('-')
      const proxy = `http://fixture-user:${proxySecret}@127.0.0.1:8765`
      await store.setConfig({
        ocr: { token }, database: { driver: 'sqlite', [secretKey]: dbSecret },
        network: { mode: 'custom', proxyUrl: proxy },
      })
      const kept = await save({ ocr: { token: '' }, database: { [secretKey]: '' }, network: { proxyUrl: 'http://127.0.0.1:8765' } })
      assert.equal((await committed()).ocr.token, token)
      assert.equal((await committed()).database[secretKey], dbSecret)
      assert.equal((await committed()).network.proxyUrl, proxy)
      const replies = await Promise.all([
        save({ ocr: { token: null }, database: { clearPassword: true }, network: { clearProxyAuth: true } }),
        otherApi['settings.set']({ patch: { ocr: { chart: true }, database: { user: 'fixture-after-clear' }, network: { mode: 'custom' } } }),
      ])
      const config = await committed()
      assert.equal(config.ocr.token, '')
      assert.equal(config.database[secretKey], '')
      assert.equal(config.network.proxyUrl, 'http://127.0.0.1:8765')
      for (const reply of [kept, ...replies, await api['settings.get']()]) {
        const serialized = JSON.stringify(reply)
        for (const secret of [token, dbSecret, proxySecret]) assert.equal(serialized.includes(secret), false, 'API 不能返回完整凭据')
      }
    })

    await t.test('配置临时文件以 0600 创建后原子提交', async () => {
      const write = fsp.writeFile
      const modes = []
      fsp.writeFile = async function (file, data, options) {
        if (String(file).startsWith(store.CONFIG_FILE + '.tmp-')) modes.push(options?.mode)
        return write.call(this, file, data, options)
      }
      try {
        await save({ storage: 'link' })
      } finally {
        fsp.writeFile = write
      }
      assert.deepEqual(modes, [0o600], 'Windows 上也检查真实文件创建调用的权限参数')
      if (process.platform !== 'win32') assert.equal((await fsp.stat(store.CONFIG_FILE)).mode & 0o777, 0o600)
      assert.equal((await committed()).storage, 'link')
    })
  } finally {
    globalThis.fetch = originalFetch
    await store.closeDb()
    await fsp.rm(root, { recursive: true, force: true })
  }
})
