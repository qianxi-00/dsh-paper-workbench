#!/usr/bin/env node
/**
 * 性能基准脚本（Stage 1A+）：
 *   1. PDF 协处理器引擎：冷启动单次 CLI（PB_PDF_NO_WORKER=1）vs 常驻 JSONL Worker（含文档 LRU 缓存）
 *      - info / render / pageLines / pageBundle / cropRegion（单次组合命令 vs 旧 3 进程冷启动）
 *   2. 存储与 HTTP 缓存（合入 Stage 1A storage-http 后运行/扩展）
 *   3. 阅读器渲染与 KaTeX 缓存（合入 Stage 1A/1B frontend-ui 后运行/扩展）
 *
 * 零外部依赖；全程使用独立临时数据目录，不触碰用户真实文库。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-bench-perf-'))
const savedEnv = { ...process.env }

process.env.DSH_PAPER_WORKBENCH_DATA = path.join(root, 'data')
process.env.PB_DB_PATH = path.join(root, 'data', 'workbench.json')
process.env.PB_DB_ENGINE = 'json'
process.env.PYTHONUTF8 = '1'
process.env.PB_FORCE_SYNTH_SAMPLE = '1'
process.env.PADDLE_OCR_TOKEN = ''

const ITERATIONS = Math.max(3, Math.min(20, Number(process.env.PB_BENCH_ITERS) || 5))

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const sum = sorted.reduce((acc, v) => acc + v, 0)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  const round = (v) => Math.round(v * 100) / 100
  return {
    n: sorted.length,
    avgMs: round(sum / sorted.length),
    medianMs: round(median),
    minMs: round(sorted[0]),
    maxMs: round(sorted[sorted.length - 1]),
  }
}

async function measure(count, fn) {
  const samples = []
  for (let i = 0; i < count; i += 1) {
    const t0 = performance.now()
    await fn(i)
    samples.push(performance.now() - t0)
  }
  return summarize(samples)
}

function generateSamplePdf(python, outPath, pageCount = 8) {
  const script = `
import sys
try:
    import pymupdf as fitz
except Exception:
    import fitz

out_path, page_count = sys.argv[1], int(sys.argv[2])
doc = fitz.open()
toc = []
pix = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 240, 140), 0)
pix.set_rect(pix.irect, (48, 112, 196))
img_bytes = pix.tobytes("png")

for idx in range(page_count):
    page = doc.new_page(width=595, height=842)
    title = f"Section {idx + 1}: Resident PDF Coprocessor Benchmark"
    page.insert_text((50, 72), title, fontsize=16)
    toc.append([1, title, idx + 1])
    for row in range(6):
        y = 115 + row * 72
        page.insert_text(
            (50, y),
            f"Left column paragraph {row + 1} on page {idx + 1}.\\n"
            f"Measuring warm resident worker latency versus cold Python spawns.",
            fontsize=10,
            lineheight=1.35,
        )
        page.insert_text(
            (315, y),
            f"Right column paragraph {row + 1} on page {idx + 1}.\\n"
            f"PyMuPDF LRU document cache eliminates repeated parse overhead.",
            fontsize=10,
            lineheight=1.35,
        )
    if idx == 0:
        page.insert_image(fitz.Rect(50, 580, 290, 720), stream=img_bytes)
        page.insert_text((50, 742), "Figure 1: Synthetic benchmark diagram for cropRegion.", fontsize=10)

doc.set_toc(toc)
doc.save(out_path)
doc.close()
`
  const res = spawnSync(python, ['-c', script, outPath, String(pageCount)], {
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  })
  assert.equal(res.status, 0, '生成基准样例 PDF 失败：' + (res.stderr || res.stdout))
}

function fmtSpeedup(coldMs, warmMs) {
  if (!warmMs || warmMs <= 0) return '∞x'
  return (coldMs / warmMs).toFixed(1) + 'x'
}

function printRow(name, cold, warm) {
  const speedup = fmtSpeedup(cold.medianMs, warm.medianMs)
  console.log(
    name.padEnd(28) +
      `${cold.medianMs.toFixed(2)} ms`.padStart(14) +
      `${warm.medianMs.toFixed(2)} ms`.padStart(14) +
      `${cold.avgMs.toFixed(2)} ms`.padStart(14) +
      `${warm.avgMs.toFixed(2)} ms`.padStart(14) +
      speedup.padStart(10),
  )
}

try {
  const pdf = await import('../lib/pdf.js')
  const found = await pdf.findPython()
  assert.ok(found && found.python, '需要可用 Python + PyMuPDF 才能运行基准测试')

  const samplePdf = path.join(root, 'bench-sample.pdf')
  generateSamplePdf(found.python, samplePdf, 8)
  const outDir = path.join(root, 'out')
  await fsp.mkdir(outDir, { recursive: true })

  // --- Stage 1A: PDF Coprocessor Engine ---
  const results = {
    meta: {
      platform: process.platform,
      node: process.version,
      python: found.version,
      iterations: ITERATIONS,
      pages: 8,
    },
    pdf: {},
    storageHttp: { status: 'pending-integration', note: '合入 storage-http 后自动启用 SQLite 索引与 HTTP ETag/Range 基准' },
    frontendUi: { status: 'pending-integration', note: '合入 frontend-ui 后自动启用 KaTeX LRU 与增量渲染基准' },
  }

  // 1) Cold baseline (PB_PDF_NO_WORKER=1)
  process.env.PB_PDF_NO_WORKER = '1'
  pdf.shutdownWorker()

  const coldInfo = await measure(ITERATIONS, async () => {
    const res = await pdf.info(samplePdf)
    assert.equal(res.pages, 8)
  })

  const coldRender = await measure(ITERATIONS, async (i) => {
    const page = (i % 8) + 1
    const out = path.join(outDir, `cold-render-${i}.png`)
    const res = await pdf.renderPage(samplePdf, page, out, 1.5)
    assert.ok(res.bytes > 0)
  })

  const coldPageLines = await measure(ITERATIONS, async (i) => {
    const page = (i % 8) + 1
    const res = await pdf.pageLines(samplePdf, page)
    assert.ok(Array.isArray(res.lines) && res.lines.length > 0)
  })

  // Legacy 2-process cold baseline: renderPage + pageLines
  const coldPageBundleLegacy = await measure(ITERATIONS, async (i) => {
    const page = (i % 8) + 1
    const out = path.join(outDir, `cold-bundle-${i}.png`)
    const [r, l] = await Promise.all([
      pdf.renderPage(samplePdf, page, out, 1.5),
      pdf.pageLines(samplePdf, page),
    ])
    assert.ok(r.bytes > 0 && l.lines.length > 0)
  })

  // Legacy 3-process cold baseline: pageLines -> render(clip) + clip_text
  const cropRect = { x: 0.08, y: 0.06, w: 0.8, h: 0.14 }
  const coldCropLegacy = await measure(ITERATIONS, async (i) => {
    const out = path.join(outDir, `cold-crop-${i}.png`)
    const linesInfo = await pdf.pageLines(samplePdf, 1)
    const px = Math.round(cropRect.x * linesInfo.width * 100) / 100
    const py = Math.round(cropRect.y * linesInfo.height * 100) / 100
    const pw = Math.round(cropRect.w * linesInfo.width * 100) / 100
    const ph = Math.round(cropRect.h * linesInfo.height * 100) / 100
    const [rendered, clipped] = await Promise.all([
      pdf.callTool('render', { path: samplePdf, page: 1, scale: 2.0, clip: [px, py, pw, ph], out }),
      pdf.callTool('clip_text', { path: samplePdf, page: 1, rects: [[px, py, px + pw, py + ph]] }),
    ])
    assert.ok(rendered.bytes > 0 && String(clipped.texts?.[0] || '').includes('Section 1'))
  })

  // 2) Warm resident worker (default mode)
  delete process.env.PB_PDF_NO_WORKER
  const tSpawn0 = performance.now()
  const warmup = await pdf.info(samplePdf)
  const workerFirstCallMs = Math.round((performance.now() - tSpawn0) * 100) / 100
  assert.equal(warmup.pages, 8)

  const warmInfo = await measure(ITERATIONS, async () => {
    const res = await pdf.info(samplePdf)
    assert.equal(res.pages, 8)
  })

  const warmRender = await measure(ITERATIONS, async (i) => {
    const page = (i % 8) + 1
    const out = path.join(outDir, `warm-render-${i}.png`)
    const res = await pdf.renderPage(samplePdf, page, out, 1.5)
    assert.ok(res.bytes > 0)
  })

  const warmPageLines = await measure(ITERATIONS, async (i) => {
    const page = (i % 8) + 1
    const res = await pdf.pageLines(samplePdf, page)
    assert.ok(Array.isArray(res.lines) && res.lines.length > 0)
  })

  const warmPageBundle = await measure(ITERATIONS, async (i) => {
    const page = (i % 8) + 1
    const out = path.join(outDir, `warm-bundle-${i}.png`)
    const res = await pdf.pageBundle(samplePdf, page, out, 1.5)
    assert.ok(res.bytes > 0 && Array.isArray(res.lines) && res.lines.length > 0)
  })

  const warmCropRegion = await measure(ITERATIONS, async (i) => {
    const out = path.join(outDir, `warm-crop-${i}.png`)
    const res = await pdf.cropRegion(samplePdf, 1, cropRect, out, 2.0)
    assert.ok(res.bytes > 0 && res.text.includes('Section 1'))
  })

  results.pdf = {
    workerFirstCallMs,
    info: { cold: coldInfo, warm: warmInfo, speedup: Number((coldInfo.medianMs / Math.max(0.01, warmInfo.medianMs)).toFixed(2)) },
    render: { cold: coldRender, warm: warmRender, speedup: Number((coldRender.medianMs / Math.max(0.01, warmRender.medianMs)).toFixed(2)) },
    pageLines: { cold: coldPageLines, warm: warmPageLines, speedup: Number((coldPageLines.medianMs / Math.max(0.01, warmPageLines.medianMs)).toFixed(2)) },
    pageBundle: { coldLegacy2Proc: coldPageBundleLegacy, warm: warmPageBundle, speedup: Number((coldPageBundleLegacy.medianMs / Math.max(0.01, warmPageBundle.medianMs)).toFixed(2)) },
    cropRegion: { coldLegacy3Proc: coldCropLegacy, warm: warmCropRegion, speedup: Number((coldCropLegacy.medianMs / Math.max(0.01, warmCropRegion.medianMs)).toFixed(2)) },
  }

  console.log('\n=== Stage 1A Benchmark: PDF Coprocessor Engine (Cold CLI vs Warm Worker) ===')
  console.log(`Runtime: Node ${process.version} | Python/PyMuPDF ${found.version} | Iterations: ${ITERATIONS} | Worker first-call: ${workerFirstCallMs} ms\n`)
  console.log(
    'Operation'.padEnd(28) +
      'Cold Med'.padStart(14) +
      'Warm Med'.padStart(14) +
      'Cold Avg'.padStart(14) +
      'Warm Avg'.padStart(14) +
      'Speedup'.padStart(10),
  )
  console.log('-'.repeat(94))
  printRow('info', coldInfo, warmInfo)
  printRow('renderPage (scale=1.5)', coldRender, warmRender)
  printRow('pageLines', coldPageLines, warmPageLines)
  printRow('pageBundle (vs 2-proc)', coldPageBundleLegacy, warmPageBundle)
  printRow('cropRegion (vs 3-proc)', coldCropLegacy, warmCropRegion)

  console.log('\n=== Post-Integration Sections ===')
  console.log(`- Storage & HTTP Caching: [${results.storageHttp.status}] ${results.storageHttp.note}`)
  console.log(`- Frontend Reader & KaTeX: [${results.frontendUi.status}] ${results.frontendUi.note}`)
  console.log('\nBENCH_JSON ' + JSON.stringify(results))

  pdf.shutdownWorker()
} finally {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key]
  Object.assign(process.env, savedEnv)
  await fsp.rm(root, { recursive: true, force: true })
}
