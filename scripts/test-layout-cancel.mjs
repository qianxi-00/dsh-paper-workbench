// 真实版面执行器、存储和归档，PDF 子进程与云端 OCR 用合成数据替代。
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { createLayout, LAYOUT_MODEL } from '../lib/layout.js'
import { createLayoutArchive } from '../lib/layout-archive.js'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-layout-cancel-'))
process.env.DSH_PAPER_WORKBENCH_DATA = root
const store = await import('../lib/store.js')
const { createApi } = await import('../lib/index.js')
await store.setConfig({ ocr: { token: 'fixture', layoutModel: LAYOUT_MODEL } })
after(async () => {
  await store.closeDb()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
})

async function fixture(id) {
  const srcPath = path.join(root, id + '.pdf')
  await fs.writeFile(srcPath, 'Synthetic PDF for fingerprinting')
  await store.addPaper({ id, title: id, srcPath, pageCount: 2 })
  const archive = createLayoutArchive({ store })
  const file = name => store.paperFile(id, name)
  const read = name => fs.readFile(file(name), 'utf8')
  const snapshot = async () => ({
    current: await read('layout-data/current.json'),
    layout: await archive.readPublished(id),
    projection: await read('layout.json'),
  })
  const calls = []
  const sizes = [1, 2].map(n => ({ n, w: 600, h: 800 }))
  let text = 'Previous layout.'
  const pdf = {
    async callTool(command, input, { signal } = {}) {
      if (command === 'info') return { pages: 2, sizes }
      if (command === 'split') {
        calls.push('split')
        await fs.writeFile(input.out, 'Synthetic split')
        return { ok: true }
      }
      if (command === 'page_lines') {
        if (input.page === 2) await pdf.lastPage?.(signal)
        return { lines: [{ x: 20, y: 40, x2: 580, y2: 70, text }] }
      }
      if (command === 'tables') {
        await pdf.tables?.(signal)
        return { tables: [] }
      }
      throw new Error('Unexpected PDF command: ' + command)
    },
  }
  const ocr = {
    async submitJob({ model }) {
      calls.push('submit')
      return { jobId: model }
    },
    async pollJob({ jobId }) {
      calls.push('poll')
      return { jsonUrl: jobId }
    },
    async fetchResults({ jsonUrl }) {
      calls.push('fetch')
      const layoutParsingResults = sizes.map(({ n, w, h }) => ({ prunedResult: {
        page_index: n - 1, width: w, height: h,
        parsing_res_list: [{ block_label: 'text', block_content: text, block_bbox: [20, 40, 580, 70] }],
      } }))
      layoutParsingResults[1].prunedResult.parsing_res_list.push({
        block_label: 'table', block_bbox: [20, 100, 580, 200],
        block_content: '<table><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table>',
      })
      if (ocr.shortBatch) {
        const page = layoutParsingResults[jsonUrl === 'PaddleOCR-VL-1.6' ? 1 : 0]
        page.prunedResult.page_index = 0
        return { text: JSON.stringify({ result: { layoutParsingResults: [page] } }) }
      }
      return { text: JSON.stringify({ result: { layoutParsingResults } }) }
    },
  }
  const runner = createLayout({ store, pdf, ocr, archive })
  await runner.runLayout(id, { resume: false })
  const before = await snapshot()
  assert.equal(before.layout.blocks[0].text, text)
  text = 'Updated layout.'
  calls.length = 0
  async function checkPreserved() {
    assert.deepEqual(await snapshot(), before)
    const partial = await runner.readPartial(id)
    assert.equal(partial.model, LAYOUT_MODEL)
    assert.deepEqual(partial.pages.map(page => page.n), [1, 2])
    assert.equal(partial.pages[1].blocks[0].block_content, text)
  }
  async function checkPublished() {
    const current = await snapshot()
    assert.notEqual(current.layout.revision, before.layout.revision)
    assert.equal(JSON.parse(current.current).revision, current.layout.revision)
    assert.equal(current.layout.blocks[0].text, text)
    assert.equal(current.layout.blocks.find(block => block.page === 2).text, text)
    assert.deepEqual(JSON.parse(current.projection), current.layout)
    await assert.rejects(fs.stat(file('layout.partial.json')), { code: 'ENOENT' })
  }
  // 记录 RPC 启动的真实执行器 Promise。Windows 上高频读取 partial 会干扰同名文件的原子替换。
  let execution
  const api = createApi({ layoutJobRunner: {
    runLayout(...args) {
      execution = runner.runLayout(...args)
      return execution
    },
  } })
  async function waitForJob() {
    // 取消或失败也由后台任务处理，等执行器停止写版面后再查终态。
    await execution.catch(() => {})
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      const status = await api['layout.status']({ id })
      // at 只在持久化快照上，等内存任务释放后再检查磁盘终态。
      if (status.job?.at && status.job.state !== 'running') {
        assert.deepEqual(status.job, JSON.parse(await read('layout.job.json')))
        return status
      }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('等待版面任务落盘超时 ' + id)
  }
  return { runner, api, pdf, ocr, archive, calls, before, read, waitForJob, checkPreserved, checkPublished }
}

for (const stage of ['last-page', 'text-progress', 'tables', 'before-publish']) {
  test('发布前取消保留旧版面和完整断点，续跑复用两页 OCR · ' + stage, async () => {
    const f = await fixture(stage)
    const controller = new AbortController()
    const { signal } = controller
    let textSignal, tableSignal
    f.pdf.lastPage = async received => {
      textSignal = received
      // 即使桥接没有因取消拒绝，正常回包也不能触发发布。
      if (stage === 'last-page') controller.abort()
    }
    f.pdf.tables = async received => {
      tableSignal = received
      if (stage === 'tables') controller.abort()
    }
    const onProgress = event => {
      if (stage === 'text-progress' && event.phase === 'text' && event.page === 2) controller.abort()
      if (stage === 'before-publish' && event.phase === 'publish') controller.abort()
    }
    await assert.rejects(f.runner.runLayout(stage, { signal, onProgress, resume: false }), /已取消/)
    assert.equal(signal.aborted, true)
    assert.equal(textSignal, signal)
    assert.equal(tableSignal, ['tables', 'before-publish'].includes(stage) ? signal : undefined)
    await f.checkPreserved()
    assert.deepEqual(f.calls, ['split', 'submit', 'poll', 'fetch'])
    f.calls.length = 0
    const resumed = await f.runner.runLayout(stage, { resume: true, model: LAYOUT_MODEL })
    assert.equal(resumed.resumedPages, 2)
    assert.deepEqual(f.calls, [])
    await f.checkPublished()
  })
}

test('文本桥拒绝的 AbortError 不能降级成服务端文字', async () => {
  const f = await fixture('abort-error')
  f.pdf.lastPage = async () => { throw new DOMException('Interrupted', 'AbortError') }
  await assert.rejects(f.runner.runLayout('abort-error'), { name: 'AbortError' })
  await f.checkPreserved()
})

test('普通文本提取失败仍可降级并正常发布重跑结果', async () => {
  const f = await fixture('fallback')
  f.pdf.lastPage = async () => { throw new Error('no text layer') }
  const layout = await f.runner.runLayout('fallback', { resume: false })
  assert.ok(layout.warnings.some(message => message.includes('no text layer')))
  await f.checkPublished()
})

async function checkRpcCancel(id, shortBatch) {
  const f = await fixture(id)
  const { api } = f
  f.ocr.shortBatch = shortBatch
  const options = { id, model: LAYOUT_MODEL, batchPages: 2, maxCloudPages: shortBatch ? 1 : 0 }
  let response, textSignal, partial, waiting
  f.pdf.lastPage = async signal => {
    textSignal = signal
    waiting = await api['layout.status']({ id })
    partial = await f.read('layout.partial.json')
    response = await api['layout.cancel']({ id })
  }
  const initial = await api['layout.start']({ ...options, resume: false })
  assert.equal(initial.state, 'running')
  const status = await f.waitForJob()
  assert.equal(response?.cancelled, true, status.job.error || '未进入末页文本提取')
  assert.equal(waiting.job.state, 'running')
  assert.equal(waiting.savedPages, 2)
  assert.equal(status.job.pages, 2)
  assert.deepEqual({
    state: status.job.state, savedPages: status.savedPages, resumable: status.resumable,
    revision: status.layout.revision, aborted: textSignal?.aborted,
  }, {
    state: 'cancelled', savedPages: 2, resumable: true,
    revision: f.before.layout.revision, aborted: true,
  })
  assert.equal(await f.read('layout.partial.json'), partial)
  await f.checkPreserved()
  const refs = JSON.parse(partial).pages.map(page => page.rawRef)
  assert.deepEqual(refs.map(ref => ref.model), [LAYOUT_MODEL, shortBatch ? 'PaddleOCR-VL-1.6' : LAYOUT_MODEL])
  for (const ref of refs) await f.archive.readRaw(id, ref)
  delete f.pdf.lastPage
  f.calls.length = 0
  await api['layout.start']({ ...options, resume: true })
  const resumed = await f.waitForJob()
  assert.equal(resumed.job.state, 'done')
  assert.equal(resumed.job.resumed, true)
  assert.equal(resumed.savedPages, 0)
  assert.equal(resumed.resumable, false)
  assert.deepEqual(f.calls, [])
  await f.checkPublished()
  const published = await f.runner.readLayout(id)
  assert.equal(published.resumedPages, 2)
  assert.equal(published.blocks.find(block => block.page === 2).sourceBlocks[0].source, shortBatch ? 'vl' : 'service')
  assert.deepEqual(published.rawRefs, shortBatch ? refs : [refs[0]])
}

test('layout.start/cancel/status：末页等待期间取消，落盘 cancelled 并可从两页续跑', async () => {
  await checkRpcCancel('rpc-cancel', false)
})

test('layout.start/cancel/status：VL 补页后取消，两页均落盘且续跑不再请求 OCR', async () => {
  await checkRpcCancel('rpc-vl-cancel', true)
})

test('layout.cancel：current 已提交后拒绝取消，正常完成并清断点', async () => {
  const id = 'rpc-published'
  const f = await fixture(id)
  const { api } = f
  let response
  const publish = f.archive.publish
  f.archive.publish = async (...args) => {
    const published = await publish(...args)
    response = await api['layout.cancel']({ id })
    return published
  }
  await api['layout.start']({ id, resume: false })
  const status = await f.waitForJob()
  assert.equal(status.job.state, 'done', status.job.error)
  assert.deepEqual(response, { ok: false, cancelled: false, publishing: true }, status.job.error || '提交后未收到取消回执')
  await f.checkPublished()
})

test('layout.cancel：开始提交后取消不能掩盖归档失败', async () => {
  const id = 'rpc-publish-failed'
  const f = await fixture(id)
  let response
  f.archive.publish = async () => {
    response = await f.api['layout.cancel']({ id })
    throw new Error('fixture publish failed')
  }
  await f.api['layout.start']({ id, resume: false })
  const status = await f.waitForJob()
  assert.deepEqual(response, { ok: false, cancelled: false, publishing: true }, status.job.error || '未进入发布阶段')
  assert.equal(status.job.state, 'failed')
  assert.equal(status.job.error, 'fixture publish failed')
  await f.checkPreserved()
})
