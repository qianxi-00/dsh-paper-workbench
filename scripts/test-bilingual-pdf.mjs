/**
 * 双语对照 / 逐页交替 PDF 导出与自适应防溢出重排测试（真实 PyMuPDF + 本地临时库）。
 *
 * 跑法：node scripts/test-bilingual-pdf.mjs
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-bilingual-test-'))
if (!process.env.DSH_PAPER_WORKBENCH_DATA) {
  process.env.DSH_PAPER_WORKBENCH_DATA = path.join(root, 'data')
}

const pdf = await import('../lib/pdf.js')
const { createTranslateJobManager } = await import('../lib/translate-jobs.js')
const { createZhPdf, MODE_FILES, ZH_FILE, ZH_META } = await import('../lib/zhpdf.js')
const { createZhPdfJobManager } = await import('../lib/zhpdf-jobs.js')

const papersRoot = path.join(root, 'papers')
const paperDir = (id) => path.join(papersRoot, id)

const store = {
  PAPERS_DIR: papersRoot,
  assertId(id) {
    if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(id)) throw new Error('非法的论文 id')
    return id
  },
  paperFile: (id, name) => path.join(paperDir(store.assertId(id)), name),
  async listPapers() {
    const entries = await fs.readdir(this.PAPERS_DIR).catch(() => [])
    return entries.map((id) => ({ id }))
  },
  async resolvePdf(id) {
    return { path: this.paperFile(id, 'paper.pdf') }
  },
  async readTrans(id) {
    try {
      return JSON.parse(await fs.readFile(this.paperFile(id, 'trans.json'), 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return { entries: {} }
      throw error
    }
  },
  async writeTrans(id, value) {
    await this.writeJsonAtomic(this.paperFile(id, 'trans.json'), value)
  },
  async writeJsonAtomic(file, value) {
    const tmp = file + '.tmp-' + Math.random().toString(36).slice(2)
    await fs.writeFile(tmp, JSON.stringify(value))
    await fs.rename(tmp, file)
  },
  async getConfig() {
    return { ai: { concurrency: 1 } }
  },
}

async function runPython(code, inputJson = null) {
  const found = await pdf.findPython()
  assert.ok(found?.python, '需要可用 Python + PyMuPDF')
  const res = spawnSync(found.python, ['-c', code], {
    input: inputJson ? JSON.stringify(inputJson) : undefined,
    encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  })
  assert.equal(res.status, 0, `Python 执行失败：${res.stderr || res.stdout}`)
  return res.stdout.trim()
}

async function createSyntheticPdf(outPath) {
  const script = `
import json, sys, pymupdf as fitz
out_path = sys.stdin.read().strip()
doc = fitz.open()

# Page 1: two-column + author byline + math formula + caption
p1 = doc.new_page(width=600, height=800)
p1.insert_text((50, 52), "Bilingual Layout Study", fontsize=16)
p1.insert_text((50, 82), "Alice Smith*, Bob Jones†", fontsize=10)
p1.insert_textbox(fitz.Rect(50, 115, 280, 175), "Left column first paragraph discussing vector PDF rendering and bilingual alignment.", fontsize=10)
p1.insert_textbox(fitz.Rect(315, 115, 550, 175), "Right column paragraph explaining layout isolation and column boundary safety.", fontsize=10)
p1.insert_text((315, 215), "E = mc^2 + alpha * beta", fontsize=11)
p1.insert_text((50, 260), "Figure 1: Pipeline overview.", fontsize=10)

# Page 2: rotated 90 degrees (native 600x450 -> rendered 450x600)
p2 = doc.new_page(width=600, height=450)
p2.insert_text((60, 70), "Methods", fontsize=14)
p2.insert_textbox(fitz.Rect(60, 105, 420, 165), "Rotated page content must align cleanly across modes.", fontsize=10)
p2.set_rotation(90)

# Page 3: two-column + algorithm block
p3 = doc.new_page(width=600, height=800)
p3.insert_text((50, 52), "Conclusion", fontsize=14)
p3.insert_textbox(fitz.Rect(50, 95, 280, 155), "Final summary paragraph in left column.", fontsize=10)
p3.insert_text((315, 95), "Algorithm 1: Adaptive Binary Search", fontsize=10)

doc.set_toc([[1, "Introduction", 1], [1, "Methods", 2], [1, "Conclusion", 3]])
doc.save(out_path)
doc.close()
print("OK")
`
  const found = await pdf.findPython()
  assert.ok(found?.python, '需要可用 Python + PyMuPDF')
  const res = spawnSync(found.python, ['-c', script], {
    input: outPath,
    encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  })
  assert.equal(res.status, 0, res.stderr || res.stdout)
}

async function inspectPdf(pdfPath) {
  const code = `
import json, sys, pymupdf as fitz
path = sys.stdin.read().strip()
doc = fitz.open(path)
pages = []
for i, page in enumerate(doc):
    r = page.rect
    w = float(r.width)
    h = float(r.height)
    pages.append({
        "n": i + 1,
        "width": round(w, 2),
        "height": round(h, 2),
        "text": page.get_text(),
        "leftText": page.get_text(clip=fitz.Rect(0, 0, w / 2.0, h)),
        "rightText": page.get_text(clip=fitz.Rect(w / 2.0, 0, w, h)),
    })
toc = doc.get_toc(simple=True)
doc.close()
print(json.dumps({"pageCount": len(pages), "pages": pages, "toc": toc}, ensure_ascii=False))
`
  const found = await pdf.findPython()
  const res = spawnSync(found.python, ['-c', code], {
    input: pdfPath,
    encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  })
  assert.equal(res.status, 0, res.stderr || res.stdout)
  return JSON.parse(res.stdout)
}

async function setupPaper(id) {
  await fs.mkdir(paperDir(id), { recursive: true })
  const pdfPath = store.paperFile(id, 'paper.pdf')
  await createSyntheticPdf(pdfPath)
  const p2Lines = (await pdf.pageLines(pdfPath, 2)).lines
  const p2HeadLine = p2Lines.find((l) => l.text.includes('Methods'))
  const p2BodyLine = p2Lines.find((l) => l.text.includes('Rotated page content'))
  assert.ok(p2HeadLine && p2BodyLine, '旋转页行提取应命中测试文本')

  const doc = {
    revision: 'rev-bilingual-1',
    sections: [
      { id: 's1', hash: 'sec1', title: 'Introduction', page: 1 },
      { id: 's2', hash: 'sec2', title: 'Methods', page: 2 },
      { id: 's3', hash: 'sec3', title: 'Conclusion', page: 3 },
    ],
    paragraphs: [
      { id: 'p-title', hash: 'h-title', kind: 'heading', page: 1, text: 'Bilingual Layout Study', bbox: [48, 34, 280, 62] },
      { id: 'p-byline', hash: 'h-byline', kind: 'body', page: 1, text: 'Alice Smith*, Bob Jones†', bbox: [48, 68, 280, 92] },
      { id: 'p-left-1', hash: 'h-left-1', kind: 'body', page: 1, text: 'Left column first paragraph discussing vector PDF rendering and bilingual alignment.', bbox: [48, 112, 282, 180] },
      { id: 'p-right-1', hash: 'h-right-1', kind: 'body', page: 1, text: 'Right column paragraph explaining layout isolation and column boundary safety.', bbox: [312, 112, 552, 180] },
      { id: 'p-formula', hash: 'h-formula', kind: 'formula', page: 1, text: 'E = mc^2 + alpha * beta', bbox: [312, 200, 520, 224] },
      { id: 'p-cap-1', hash: 'h-cap-1', kind: 'caption', page: 1, text: 'Figure 1: Pipeline overview.', bbox: [48, 245, 250, 270] },
      { id: 'p-rot-head', hash: 'h-rot-head', kind: 'heading', page: 2, text: 'Methods', bbox: [p2HeadLine.x - 2, p2HeadLine.y - 2, p2HeadLine.x2 + 2, p2HeadLine.y2 + 2] },
      { id: 'p-rot-body', hash: 'h-rot-body', kind: 'body', page: 2, text: 'Rotated page content must align cleanly across modes.', bbox: [p2BodyLine.x - 2, p2BodyLine.y - 2, p2BodyLine.x2 + 2, p2BodyLine.y2 + 2] },
      { id: 'p-conc-head', hash: 'h-conc-head', kind: 'heading', page: 3, text: 'Conclusion', bbox: [48, 34, 200, 62] },
      { id: 'p-conc-body', hash: 'h-conc-body', kind: 'body', page: 3, text: 'Final summary paragraph in left column.', bbox: [48, 90, 282, 155] },
      { id: 'p-alg', hash: 'h-alg', kind: 'algorithm', page: 3, text: 'Algorithm 1: Adaptive Binary Search', bbox: [312, 80, 540, 110] },
    ],
  }

  const trans = {
    entries: {
      'h-title': { zh: '双语版面研究' },
      'h-left-1': { zh: '左栏第一段讨论矢量排版与双语对齐机制。' },
      'h-right-1': { zh: '右栏段落说明版面隔离与栏边界安全性。' },
      'h-cap-1': { zh: '图 1：流程总览。' },
      'h-rot-head': { zh: '方法' },
      'h-rot-body': { zh: '旋转页面内容在各种导出模式下均需准确对齐。' },
      'h-conc-head': { zh: '结论' },
      'h-conc-body': { zh: '左栏最终总结段落。' },
      't:sec1': { zh: '引言' },
      't:sec2': { zh: '方法' },
      't:sec3': { zh: '结论' },
    },
  }

  await fs.writeFile(store.paperFile(id, 'doc.json'), JSON.stringify(doc))
  await store.writeTrans(id, trans)
  return { pdfPath, doc, trans }
}

after(async () => {
  pdf.shutdownWorker('test done')
  await fs.rm(root, { recursive: true, force: true })
})

test('zh-only / interleaved / side-by-side 全部生成成功、隔离缓存且保留不可替换区域与书签映射', async () => {
  const id = 'paper-modes'
  const { doc } = await setupPaper(id)
  const zhpdf = createZhPdf({ store, pdf })

  const zhOnly = await zhpdf.build({ id, doc, mode: 'zh-only', autoFit: true, minFontSize: 5.5 })
  assert.equal(zhOnly.ok, true)
  assert.equal(zhOnly.mode, 'zh-only')
  assert.equal(zhOnly.skipped, 0)
  assert.equal(zhOnly.pages, 3)
  assert.equal(zhOnly.writtenBlocks, 8)
  assert.equal(path.basename(zhOnly.path), ZH_FILE)

  const interleaved = await zhpdf.build({ id, doc, mode: 'interleaved', autoFit: true, minFontSize: 5.5 })
  assert.equal(interleaved.ok, true)
  assert.equal(interleaved.mode, 'interleaved')
  assert.equal(interleaved.skipped, 0)
  assert.equal(interleaved.pages, 6)
  assert.equal(interleaved.writtenBlocks, 8)
  assert.equal(path.basename(interleaved.path), MODE_FILES.interleaved.pdf)

  const sideBySide = await zhpdf.build({ id, doc, mode: 'side-by-side', autoFit: true, minFontSize: 5.5 })
  assert.equal(sideBySide.ok, true)
  assert.equal(sideBySide.mode, 'side-by-side')
  assert.equal(sideBySide.skipped, 0)
  assert.equal(sideBySide.pages, 3)
  assert.equal(sideBySide.writtenBlocks, 8)
  assert.equal(path.basename(sideBySide.path), MODE_FILES['side-by-side'].pdf)

  // 三种产物互相独立、互不覆盖
  for (const mode of ['zh-only', 'interleaved', 'side-by-side']) {
    const st = await zhpdf.status({ id, mode })
    assert.equal(st.exists, true)
    assert.equal(st.stale, false)
    assert.equal(st.mode, mode)
    assert.equal(st.writtenBlocks, 8)
    assert.equal(st.skipped, 0)
    assert.ok(st.sourceFingerprint)
    assert.ok(st.generatedAt)
    const meta = JSON.parse(await fs.readFile(zhpdf.metaFileOf(id, mode), 'utf8'))
    assert.equal(meta.mode, mode)
    assert.equal(meta.skipped, 0)
    assert.equal(meta.writtenBlocks, 8)
    assert.ok(Array.isArray(meta.overflowBlocks))
    assert.ok(typeof meta.autoScaledBlocks === 'number')
    assert.ok(meta.sourceFingerprint)
    assert.ok(meta.generatedAt)
  }

  // 检查 interleaved：2N=6 页、奇偶交替、书签重映射到 [1, 3, 5]、作者/公式/算法保留
  const interInfo = await inspectPdf(interleaved.path)
  assert.equal(interInfo.pageCount, 6)
  assert.match(interInfo.pages[0].text, /Bilingual Layout Study/)
  assert.match(interInfo.pages[1].text, /双语版面研究/)
  assert.match(interInfo.pages[1].text, /Alice Smith\*/)
  assert.match(interInfo.pages[1].text, /E = mc\^2/)
  assert.match(interInfo.pages[2].text, /Rotated page content/)
  assert.match(interInfo.pages[3].text, /旋转页面内容/)
  assert.match(interInfo.pages[4].text, /Final summary paragraph/)
  assert.match(interInfo.pages[5].text, /左栏最终总结段落/)
  assert.match(interInfo.pages[5].text, /Algorithm 1: Adaptive Binary Search/)
  assert.deepEqual(interInfo.toc, [[1, 'Introduction', 1], [1, 'Methods', 3], [1, 'Conclusion', 5]])

  // 检查 side-by-side：N=3 页、双倍宽（含旋转页 450*2 x 600）、左原文右译文、书签保留 [1, 2, 3]
  const sbsInfo = await inspectPdf(sideBySide.path)
  assert.equal(sbsInfo.pageCount, 3)
  assert.deepEqual([sbsInfo.pages[0].width, sbsInfo.pages[0].height], [1200, 800])
  assert.deepEqual([sbsInfo.pages[1].width, sbsInfo.pages[1].height], [900, 600])
  assert.deepEqual([sbsInfo.pages[2].width, sbsInfo.pages[2].height], [1200, 800])
  assert.match(sbsInfo.pages[0].leftText, /Left column first paragraph/)
  assert.match(sbsInfo.pages[0].rightText, /左栏第一段讨论矢量排版/)
  assert.match(sbsInfo.pages[0].rightText, /E = mc\^2/)
  assert.match(sbsInfo.pages[1].leftText, /Rotated page content/)
  assert.match(sbsInfo.pages[1].rightText, /旋转页面内容/)
  assert.match(sbsInfo.pages[2].leftText, /Final summary paragraph/)
  assert.match(sbsInfo.pages[2].rightText, /左栏最终总结段落/)
  assert.match(sbsInfo.pages[2].rightText, /Algorithm 1: Adaptive Binary Search/)
  assert.deepEqual(sbsInfo.toc, [[1, 'Introduction', 1], [1, 'Methods', 2], [1, 'Conclusion', 3]])

  // CLI 单次调用 build_bilingual_pdf 也支持
  const cliOut = path.join(root, 'cli-sbs.pdf')
  const prevNoWorker = process.env.PB_PDF_NO_WORKER
  process.env.PB_PDF_NO_WORKER = '1'
  try {
    const cliRes = await pdf.callTool('build_bilingual_pdf', {
      path: store.paperFile(id, 'paper.pdf'),
      out: cliOut,
      mode: 'side-by-side',
      autoFit: true,
      minFontSize: 5.5,
      pages: [{ n: 1, blocks: [{ blockId: 'p-left-1', kind: 'body', rect: [48, 112, 282, 180], source: 'Left column first paragraph discussing vector PDF rendering and bilingual alignment.', text: '命令行模式双语导出测试。' }] }],
    })
    assert.equal(cliRes.ok, true)
    assert.equal(cliRes.mode, 'side-by-side')
    assert.equal(cliRes.pages, 3)
  } finally {
    if (prevNoWorker === undefined) delete process.env.PB_PDF_NO_WORKER
    else process.env.PB_PDF_NO_WORKER = prevNoWorker
  }

  // --worker 常驻 JSONL 调度表也注册了 build_bilingual_pdf
  const foundPy = await pdf.findPython()
  const workerOut = path.join(root, 'worker-interleaved.pdf')
  const workerReq = JSON.stringify({
    reqId: 'w-bilingual-1',
    command: 'build_bilingual_pdf',
    payload: {
      path: store.paperFile(id, 'paper.pdf'),
      out: workerOut,
      mode: 'interleaved',
      autoFit: true,
      minFontSize: 5.5,
      pages: [{ n: 1, blocks: [{ blockId: 'p-left-1', kind: 'body', rect: [48, 112, 282, 180], source: 'Left column first paragraph discussing vector PDF rendering and bilingual alignment.', text: '常驻工作进程双语导出测试。' }] }],
    },
  }) + '\n' + JSON.stringify({ reqId: 'w-stop', command: 'shutdown', payload: {} }) + '\n'
  const workerProc = spawnSync(foundPy.python, [pdf.TOOL, '--worker'], {
    input: workerReq,
    encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  })
  assert.equal(workerProc.status, 0, workerProc.stderr || workerProc.stdout)
  const workerLines = workerProc.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line))
  const workerRes = workerLines.find((item) => item.reqId === 'w-bilingual-1')
  assert.equal(workerRes?.ok, true)
  assert.equal(workerRes?.mode, 'interleaved')
  assert.equal(workerRes?.pages, 6)
})

test('长译文触发自适应字号缩放（autoScaledBlocks > 0）且不截断、不越界到右栏', async () => {
  const id = 'paper-autofit'
  const { doc, trans } = await setupPaper(id)
  const longText = '这是一段显著长于原始英文篇幅的中文翻译内容用于验证在双栏紧凑文本框中通过二分查找自适应缩小字号与微调行高从而确保整段译文既不溢出到右栏也不越过页边距并且完整保留结尾标记。'
  trans.entries['h-left-1'] = { zh: longText }
  await store.writeTrans(id, trans)

  const zhpdf = createZhPdf({ store, pdf })
  const res = await zhpdf.build({ id, doc, mode: 'side-by-side', autoFit: true, minFontSize: 5.5 })
  assert.equal(res.ok, true)
  assert.equal(res.skipped, 0)
  assert.ok(res.autoScaledBlocks >= 1, `期望 autoScaledBlocks >= 1，实际 ${res.autoScaledBlocks}`)
  assert.deepEqual(res.overflowBlocks, [])

  const info = await inspectPdf(res.path)
  assert.match(info.pages[0].rightText, /完整保留结尾标记/)
  assert.match(info.pages[0].rightText, /右栏段落说明版面隔离/)
})

test('极端超长译文精确上报 overflowBlocks，且暂存失败与回滚绝不损坏已有 paper-zh.pdf', async () => {
  const id = 'paper-overflow'
  const { doc, trans, pdfPath } = await setupPaper(id)
  const zhpdf = createZhPdf({ store, pdf })

  // 先生成并保存一份有效的 paper-zh.pdf
  const baseline = await zhpdf.build({ id, doc, mode: 'zh-only', autoFit: true, minFontSize: 5.5 })
  assert.equal(baseline.ok, true)
  const baselinePdfBytes = await fs.readFile(zhpdf.fileOf(id, 'zh-only'))
  const baselineMetaBytes = await fs.readFile(zhpdf.metaFileOf(id, 'zh-only'))

  // 直接验证 pdf_tool 的 build_bilingual_pdf 在极端溢出时的结构化报告
  const extremeText = '极端溢出测试文本用于突破最小字号与最大行高极限验证绝不静默截断。'.repeat(60)
  const stagedProbe = path.join(root, 'overflow-probe.pdf')
  const toolRes = await pdf.callTool('build_bilingual_pdf', {
    path: pdfPath,
    out: stagedProbe,
    mode: 'zh-only',
    autoFit: true,
    minFontSize: 5.5,
    pages: [{
      n: 1,
      blocks: [{
        blockId: 'p-left-1',
        kind: 'body',
        rect: [48, 112, 282, 180],
        source: 'Left column first paragraph discussing vector PDF rendering and bilingual alignment.',
        text: extremeText,
      }],
    }],
  })
  assert.equal(toolRes.ok, true)
  assert.equal(toolRes.skipped, 1)
  assert.equal(toolRes.writtenBlocks, 0)
  assert.equal(toolRes.overflowBlocks.length, 1)
  const ov = toolRes.overflowBlocks[0]
  assert.equal(ov.page, 1)
  assert.equal(ov.blockId, 'p-left-1')
  assert.equal(ov.kind, 'body')
  assert.equal(ov.minFontSize, 5.5)
  assert.ok(ov.requiredHeight > ov.boxHeight, `期望 requiredHeight > boxHeight，实际 ${ov.requiredHeight} <= ${ov.boxHeight}`)
  // 未擦除英文（绝不擦完留空白或截断）
  const probeInfo = await inspectPdf(stagedProbe)
  assert.match(probeInfo.pages[0].text, /Left column first paragraph/)

  // 再通过 zhpdf.build 触发暂存失败：必须拒绝发布并完整保留原有 paper-zh.pdf 与元数据
  trans.entries['h-left-1'] = { zh: extremeText }
  await store.writeTrans(id, trans)
  let caught = null
  try {
    await zhpdf.build({ id, doc, mode: 'zh-only', autoFit: true, minFontSize: 5.5 })
  } catch (error) {
    caught = error
  }
  assert.ok(caught, '极端溢出时 zhpdf.build 必须拒绝发布')
  assert.ok(Array.isArray(caught.overflowBlocks) && caught.overflowBlocks.length === 1)
  assert.equal(caught.overflowBlocks[0].blockId, 'p-left-1')
  assert.deepEqual(await fs.readFile(zhpdf.fileOf(id, 'zh-only')), baselinePdfBytes)
  assert.deepEqual(await fs.readFile(zhpdf.metaFileOf(id, 'zh-only')), baselineMetaBytes)

  // 元数据写入失败回滚也不能损坏原有 paper-zh.pdf
  const { trans: validTrans } = await setupPaper(id + '-rollback')
  await store.writeTrans(id, validTrans)
  const blockedTmp = zhpdf.metaFileOf(id, 'zh-only') + '.tmp'
  await fs.mkdir(blockedTmp)
  try {
    await assert.rejects(
      zhpdf.build({ id, doc, mode: 'zh-only', autoFit: true, minFontSize: 5.5 }),
      /生成记录保存失败/,
    )
  } finally {
    await fs.rm(blockedTmp, { recursive: true, force: true })
  }
  assert.deepEqual(await fs.readFile(zhpdf.fileOf(id, 'zh-only')), baselinePdfBytes)
  assert.deepEqual(await fs.readFile(zhpdf.metaFileOf(id, 'zh-only')), baselineMetaBytes)
})

test('zhpdf-jobs 支持双语模式参数与按模式清理', async () => {
  const id = 'paper-jobs'
  const { doc } = await setupPaper(id)
  const docSvc = { async getDoc() { return { doc } } }
  const ai = { async *translate() {} }
  const translation = createTranslateJobManager({ ai, store })
  const zhpdf = createZhPdf({ store, pdf, doc: docSvc })
  const jobs = createZhPdfJobManager({ store, doc: docSvc, zhpdf, translateJobs: translation })

  const job = await jobs.prepare({ id, mode: 'side-by-side', autoFit: true, minFontSize: 5.5 })
  assert.equal(job.mode, 'side-by-side')
  assert.equal(job.autoFit, true)
  assert.equal(job.minFontSize, 5.5)

  const deadline = Date.now() + 15000
  let done = job
  while (Date.now() < deadline && done.status === 'running') {
    await new Promise((r) => setTimeout(r, 40))
    done = await jobs.status({ id, mode: 'side-by-side' })
  }
  assert.equal(done.status, 'done', done.error)
  assert.equal(done.result.mode, 'side-by-side')
  assert.equal(done.result.skipped, 0)
  assert.equal(done.result.pages, 3)

  // 生成 zh-only，再按 mode='interleaved' 清理，互不影响
  await zhpdf.build({ id, doc, mode: 'zh-only' })
  await zhpdf.build({ id, doc, mode: 'interleaved' })
  await zhpdf.clear(id, { mode: 'interleaved' })
  assert.equal((await zhpdf.status(id, { mode: 'interleaved' })).exists, false)
  assert.equal((await zhpdf.status(id, { mode: 'zh-only' })).exists, true)
  assert.equal((await zhpdf.status(id, { mode: 'side-by-side' })).exists, true)
})
