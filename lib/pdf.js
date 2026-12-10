/**
 * PDF 能力桥：把 Python(PyMuPDF) 当成一个"命令行协处理器"。
 *
 * 为什么用子进程而不是纯 JS：
 *   - DSH 是 Windows 桌面端，chokidar/pdfjs 之外没有现成的 PDF 取字/渲页依赖；
 *   - 本机 Anaconda 已带 PyMuPDF，取文本 + 取坐标 + 渲页是一条命令的事；
 *   - 子进程坏了只会降级（改走浏览器原生 PDF 查看器），不会拖垮插件。
 *
 * 协议：
 *   - 默认常驻 worker：python assets/pdf_tool.py --worker（JSONL 双向管道，文档 LRU 缓存）
 *   - 单次兼容模式（PB_PDF_NO_WORKER=1 或未知命令）：python assets/pdf_tool.py <command> < payload.json > {"ok":true,...}
 */
import { spawn } from 'node:child_process'
import { existsSync, promises as fsp } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getConfig } from './store.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
export const TOOL = path.join(ROOT, 'assets', 'pdf_tool.py')

const IS_WIN = process.platform === 'win32'

/**
 * 解释器候选顺序：环境变量 → 设置里填的路径 → 常见命令名。
 * 跨平台：macOS/Linux 上没有 `python`（只有 `python3`），Windows 上 `py` 是官方启动器。
 * `F:\ProGramApp\Anaconda\python.exe` 只是本机开发者的习惯路径，别的机器上探测失败会自动跳过。
 */
const CANDIDATES = [
  process.env.DSH_PAPER_PYTHON,
  process.env.PYTHON,
  IS_WIN ? 'F:\\ProGramApp\\Anaconda\\python.exe' : null,
  IS_WIN ? 'py' : 'python3',
  'python',
  'python3',
].filter((value, index, list) => Boolean(value) && list.indexOf(value) === index)

/** 探测失败的结果只缓存 30 秒：用户刚 pip install 完不用重启插件。 */
const MISS_TTL_MS = 30 * 1000
const WORKER_COMMANDS = new Set([
  'info',
  'text',
  'outline',
  'render',
  'figures',
  'clip_text',
  'page_lines',
  'split',
  'tables',
  'zhpdf',
  'build_bilingual_pdf',
  'crop_region',
  'page_bundle',
])
let pythonCache = null // { at, value }
let pythonInflight = null
let pythonGeneration = 0
let worker = null
let nextReqSeq = 0
let exitHookInstalled = false


function run(command, args, { input = '', timeoutMs = 60000, maxBytes = 96 * 1024 * 1024, signal } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    const out = []
    const err = []
    let size = 0
    let done = false
    const finish = (result) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const onAbort = () => {
      child.kill()
      finish({ code: -4, stdout: '', stderr: '已暂停 PDF 处理' })
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* 已经退出 */
      }
      finish({ code: -1, stdout: Buffer.concat(out).toString('utf8'), stderr: '超时 ' + timeoutMs + 'ms' })
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
        finish({ code: -2, stdout: '', stderr: '输出超过上限' })
        return
      }
      out.push(chunk)
    })
    child.stderr.on('data', (chunk) => err.push(chunk))
    child.on('error', (error) => finish({ code: -3, stdout: '', stderr: error.message }))
    child.on('close', (code) => finish({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }))

    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })

    if (input) child.stdin.end(input)
    else child.stdin.end()
  })
}

/** 探测一个解释器能否 import pymupdf/fitz；能就返回它。 */
async function probe(command) {
  const code = 'import sys\ntry:\n import pymupdf as fitz\nexcept Exception:\n import fitz\nprint(fitz.__doc__.split()[1], sys.version.split()[0])'
  const result = await run(command, ['-c', code], {
    timeoutMs: 20000,
  })
  if (result.code === 0) return { python: command, version: result.stdout.trim() }
  return null
}

/** 结果缓存：探测一次要 ~200ms，不值得每个请求都探；失败结果只缓存 30 秒。 */
export function findPython(force = false) {
  const now = Date.now()
  if (!force && pythonCache && (pythonCache.value !== null || now - pythonCache.at < MISS_TTL_MS)) {
    return Promise.resolve(pythonCache.value)
  }
  const generation = pythonGeneration
  if (pythonInflight && pythonInflight.generation === generation) return pythonInflight.promise
  const inflight = { generation, promise: null }
  inflight.promise = (async () => {
    try {
      const configured = (await getConfig()).python
      const list = [configured, ...CANDIDATES].filter(Boolean)
      for (const candidate of list) {
        const found = await probe(candidate)
        if (found) {
          if (generation === pythonGeneration) pythonCache = { at: Date.now(), value: found }
          return found
        }
      }
      if (generation === pythonGeneration) pythonCache = { at: Date.now(), value: null }
      return null
    } finally {
      if (pythonInflight === inflight) pythonInflight = null
    }
  })()
  pythonInflight = inflight
  return inflight.promise
}

function setWorkerRef(w, active) {
  if (!w || !w.child) return
  const method = active ? 'ref' : 'unref'
  try { w.child[method]?.() } catch { /* ignore */ }
  try { w.child.stdin?.[method]?.() } catch { /* ignore */ }
  try { w.child.stdout?.[method]?.() } catch { /* ignore */ }
  try { w.child.stderr?.[method]?.() } catch { /* ignore */ }
}

function forceKillChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  try {
    child.kill()
  } catch {
    /* already exited */
  }
}

function ensureExitHook() {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.once('exit', () => {
    if (worker?.child) forceKillChild(worker.child)
  })
}

function settleItem(item, fn, value) {
  if (!item || item.settled) return false
  item.settled = true
  clearTimeout(item.timer)
  if (item.signal && item.onAbort) {
    item.signal.removeEventListener('abort', item.onAbort)
    item.onAbort = null
  }
  fn(value)
  return true
}

function killWorker(w) {
  if (!w) return
  w.dead = true
  if (worker === w) worker = null
  forceKillChild(w.child)
}

function spawnWorker(python, generation) {
  ensureExitHook()
  const child = spawn(python, [TOOL, '--worker'], {
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  })
  const w = {
    child,
    python,
    generation,
    chunks: [],
    chunkBytes: 0,
    stderrTail: '',
    queue: [],
    current: null,
    dead: false,
    shuttingDown: false,
    shutdownReason: '',
  }
  child.stdin.on('error', () => {
    /* EPIPE 由 close 事件统一恢复/报错 */
  })
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8')
    w.stderrTail = (w.stderrTail + text).slice(-1000)
  })
  child.stdout.on('data', (chunk) => handleWorkerStdout(w, chunk))
  child.on('error', (error) => handleWorkerClose(w, -3, error.message))
  child.on('close', (code) => handleWorkerClose(w, code, ''))
  setWorkerRef(w, false)
  return w
}

function ensureWorker(python, generation) {
  if (worker && !worker.dead && !worker.shuttingDown && worker.python === python && worker.generation === generation) {
    return worker
  }
  if (worker) shutdownWorker()
  worker = spawnWorker(python, generation)
  return worker
}

function failWorkerLine(w, detail) {
  const active = w.current
  w.current = null
  if (active) {
    settleItem(active, active.reject, new Error('PDF 工具执行失败（' + active.command + '）：' + detail))
  }
  killWorker(w)
}

function handleWorkerStdout(w, chunk) {
  if (w.dead) return
  w.chunks.push(chunk)
  w.chunkBytes += chunk.length
  if (w.current && w.chunkBytes > w.current.maxBytes) {
    failWorkerLine(w, '输出超过上限')
    return
  }
  if (!chunk.includes(0x0a)) return
  let buf = Buffer.concat(w.chunks, w.chunkBytes)
  w.chunks = []
  w.chunkBytes = 0
  let offset = 0
  while (true) {
    const nl = buf.indexOf(0x0a, offset)
    if (nl < 0) break
    const lineBuf = buf.subarray(offset, nl)
    offset = nl + 1
    if (w.current && lineBuf.length > w.current.maxBytes) {
      failWorkerLine(w, '输出超过上限')
      return
    }
    const line = lineBuf.toString('utf8').trim()
    if (!line) continue
    const active = w.current
    if (!active) continue
    let parsed = null
    try {
      parsed = JSON.parse(line)
    } catch {
      const detail = [w.stderrTail.trim(), line].filter(Boolean).join(' ').slice(0, 500)
      failWorkerLine(w, detail || '返回了无效 JSON')
      return
    }
    if (parsed && parsed.reqId !== undefined && parsed.reqId !== active.reqId) {
      continue
    }
    w.current = null
    if (parsed?.ok === false) {
      settleItem(active, active.reject, new Error(parsed.error || 'PDF 工具返回失败'))
    } else if (!parsed || typeof parsed !== 'object') {
      settleItem(active, active.reject, new Error('PDF 工具执行失败（' + active.command + '）：返回了无效 JSON'))
    } else {
      delete parsed.reqId
      settleItem(active, active.resolve, parsed)
    }
    pumpWorker(w)
  }
  if (offset < buf.length) {
    const rest = buf.subarray(offset)
    w.chunks = [rest]
    w.chunkBytes = rest.length
  }
}

function pumpWorker(w) {
  if (!w || w.dead || w.shuttingDown) return
  if (w.current) return
  while (w.queue.length > 0) {
    const next = w.queue.shift()
    if (next.settled) continue
    w.current = next
    setWorkerRef(w, true)
    const frame = JSON.stringify({ reqId: next.reqId, command: next.command, payload: next.payload }) + '\n'
    try {
      w.child.stdin.write(frame)
    } catch (error) {
      w.current = null
      w.queue.unshift(next)
      handleWorkerClose(w, -3, error.message)
    }
    return
  }
  setWorkerRef(w, false)
}

function handleWorkerClose(w, code, errorMessage) {
  if (w.dead && !w.current && w.queue.length === 0) return
  w.dead = true
  if (worker === w) worker = null
  const active = w.current
  w.current = null
  const pending = w.queue.splice(0)
  const detail = [errorMessage, w.stderrTail.trim()].filter(Boolean).join(' ').slice(0, 500)

  if (active && !active.settled) {
    // 空闲超时与新请求竞态退出（code === 0）时，自动拉起新 worker 透明重试一次
    if (!active.retried && code === 0 && !w.shuttingDown && !active.signal?.aborted) {
      active.retried = true
      pending.unshift(active)
    } else if (w.shuttingDown && w.shutdownReason) {
      settleItem(active, active.reject, new Error(w.shutdownReason))
    } else {
      settleItem(
        active,
        active.reject,
        new Error('PDF 工具执行失败（' + active.command + '）：' + (detail || '退出码 ' + code)),
      )
    }
  }

  const remaining = pending.filter((item) => !item.settled && !item.signal?.aborted)
  if (remaining.length === 0) return
  if (w.shuttingDown) {
    const reason = w.shutdownReason || 'PDF 常驻服务已停止'
    for (const item of remaining) settleItem(item, item.reject, new Error(reason))
    return
  }
  // 崩溃自动恢复：排队的未执行请求迁移到新 worker
  const replacement = ensureWorker(w.python, w.generation)
  for (const item of remaining) {
    item.worker = replacement
    replacement.queue.push(item)
  }
  pumpWorker(replacement)
}

/** 主动关闭常驻 Python worker（切换解释器或退出清理时调用）。 */
export function shutdownWorker(reason = '') {
  const old = worker
  if (!old) return
  worker = null
  old.shuttingDown = true
  old.shutdownReason = reason
  if (!old.current && old.queue.length === 0 && old.child && old.child.exitCode === null) {
    setWorkerRef(old, false)
    try {
      old.child.stdin.end(JSON.stringify({ reqId: '_shutdown', command: 'shutdown', payload: {} }) + '\n')
    } catch {
      forceKillChild(old.child)
      return
    }
    const timer = setTimeout(() => forceKillChild(old.child), 500)
    timer.unref?.()
    old.child.once('close', () => clearTimeout(timer))
    return
  }
  old.dead = true
  forceKillChild(old.child)
}

function callWorker(found, generation, command, payload, options) {
  return new Promise((resolve, reject) => {
    const timeoutMs = options.timeoutMs || 60000
    const maxBytes = options.maxBytes || 96 * 1024 * 1024
    const signal = options.signal
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const w = ensureWorker(found.python, generation)
    const item = {
      reqId: 'r' + (++nextReqSeq),
      command,
      payload: payload || {},
      maxBytes,
      signal,
      onAbort: null,
      timer: null,
      worker: w,
      retried: false,
      settled: false,
      resolve,
      reject,
    }
    const removeFromQueue = () => {
      const target = item.worker
      if (!target) return false
      const idx = target.queue.indexOf(item)
      if (idx >= 0) {
        target.queue.splice(idx, 1)
        if (!target.current && target.queue.length === 0) setWorkerRef(target, false)
        return true
      }
      return false
    }
    item.timer = setTimeout(() => {
      if (item.settled) return
      const err = new Error('PDF 工具执行失败（' + command + '）：超时 ' + timeoutMs + 'ms')
      if (removeFromQueue()) {
        settleItem(item, reject, err)
        return
      }
      const target = item.worker
      if (target && target.current === item) target.current = null
      settleItem(item, reject, err)
      killWorker(target)
    }, timeoutMs)

    if (signal) {
      item.onAbort = () => {
        if (item.settled) return
        const reason = signal.reason
        if (removeFromQueue()) {
          settleItem(item, reject, reason)
          return
        }
        const target = item.worker
        if (target && target.current === item) target.current = null
        settleItem(item, reject, reason)
        killWorker(target)
      }
      signal.addEventListener('abort', item.onAbort, { once: true })
    }

    w.queue.push(item)
    pumpWorker(w)
  })
}

/** 设置里换了 Python 路径后清掉缓存，关闭旧 worker，下一次调用立刻重新探测。 */
export function resetPython() {
  pythonGeneration += 1
  pythonCache = null
  shutdownWorker('已切换 Python 解释器')
}

function hasSiteCustomizeHook() {
  const raw = process.env.PYTHONPATH
  if (!raw) return false
  for (const dir of raw.split(path.delimiter)) {
    if (dir && existsSync(path.join(dir, 'sitecustomize.py'))) return true
  }
  return false
}

/** 调一次 Python 工具；默认走常驻 worker（PB_PDF_NO_WORKER=1 回退单次子进程），失败抛中文错误。 */
export async function callTool(command, payload, options = {}) {
  options.signal?.throwIfAborted()
  const generation = pythonGeneration
  const found = await findPython()
  if (!found) {
    throw new Error(
      '没找到可用的 Python + PyMuPDF。请安装 Python 依赖（pip install pymupdf），或在插件设置里指定 python 路径。',
    )
  }
  options.signal?.throwIfAborted()
  const useWorker =
    process.env.PB_PDF_NO_WORKER !== '1' &&
    WORKER_COMMANDS.has(command) &&
    !hasSiteCustomizeHook()
  if (useWorker) {
    return callWorker(found, generation, command, payload, options)
  }
  const result = await run(found.python, [TOOL, command], {
    input: JSON.stringify(payload || {}),
    timeoutMs: options.timeoutMs || 60000,
    maxBytes: options.maxBytes || 96 * 1024 * 1024,
    signal: options.signal,
  })
  options.signal?.throwIfAborted()
  const text = String(result.stdout || '').trim()
  let parsed = null
  if (text) {
    try {
      // 工具约定只输出一行 JSON；万一混了日志，取最后一行的 { 开头片段
      const line = text.slice(text.lastIndexOf('\n{') + 1)
      parsed = JSON.parse(line.startsWith('{') ? line : text)
    } catch {
      parsed = null
    }
  }
  if (parsed?.ok === false) throw new Error(parsed.error || 'PDF 工具返回失败')
  if (result.code !== 0 || parsed === null) {
    const detail = [result.stderr, text].filter(Boolean).join(' ').slice(0, 500)
    throw new Error('PDF 工具执行失败（' + command + '）：' + (detail || '退出码 ' + result.code))
  }
  return parsed
}

export async function info(pdfPath) {
  const value = await callTool('info', { path: pdfPath }, { timeoutMs: 30000 })
  return value
}

export async function extractText(pdfPath) {
  const value = await callTool('text', { path: pdfPath, pages: 'all' }, { timeoutMs: 120000, maxBytes: 192 * 1024 * 1024 })
  return value
}

export async function outline(pdfPath) {
  const value = await callTool('outline', { path: pdfPath }, { timeoutMs: 45000 })
  return value
}

export async function renderPage(pdfPath, page, outPath, scale = 2) {
  const value = await callTool(
    'render',
    { path: pdfPath, page, scale, out: outPath },
    { timeoutMs: 45000 },
  )
  return value
}

/** 取单页行级文本与渲染坐标框（供「原文页」透明可交互文本层叠加使用）。 */
export async function pageLines(pdfPath, page) {
  return callTool('page_lines', { path: pdfPath, page: Math.max(1, Math.trunc(Number(page) || 1)) }, { timeoutMs: 30000 })
}

/** 单次调用同时返回单页渲染 PNG 与行级文本坐标框。 */
export async function pageBundle(pdfPath, page, outPath, scale = 2) {
  return callTool(
    'page_bundle',
    { path: pdfPath, page: Math.max(1, Math.trunc(Number(page) || 1)), scale, out: outPath },
    { timeoutMs: 45000 },
  )
}

/** 按归一化比例框（支持 { x, y, w, h } 或 { x0, y0, x1, y1 }，范围 0..1）裁剪单页局部高清 PNG 并提取框内文本层。 */
export async function cropRegion(pdfPath, page, normRect, outPath, scale = 2.2) {
  const pageNo = Math.max(1, Math.trunc(Number(page) || 1))
  const res = await callTool(
    'crop_region',
    {
      path: pdfPath,
      page: pageNo,
      rect: normRect && typeof normRect === 'object' ? normRect : {},
      out: outPath,
      scale,
    },
    { timeoutMs: 45000 },
  )
  return {
    page: res.page || pageNo,
    path: outPath,
    width: res.width,
    height: res.height,
    bytes: res.bytes,
    text: String(res.text || '').trim(),
    clipPt: res.clipPt,
  }
}

export async function buildBilingualPdf(pdfPath, outPath, pages, options = {}) {
  const mode = String(options.mode || 'zh-only').trim().toLowerCase()
  const command = mode === 'zh-only' ? 'zhpdf' : 'build_bilingual_pdf'
  return callTool(
    command,
    {
      path: pdfPath,
      out: outPath,
      pages,
      lineheight: Number(options.lineheight) || 1.3,
      autoFit: options.autoFit === undefined ? true : Boolean(options.autoFit),
      minFontSize: options.minFontSize === undefined ? 5.5 : Number(options.minFontSize),
      ...(mode === 'zh-only' ? {} : { mode }),
    },
    { timeoutMs: options.timeoutMs || 300000, signal: options.signal },
  )
}

/** 读缓存文本；缓存按源 PDF 的 mtime+size 失效。 */
export async function loadText(meta, pdfPath, cacheRead, cacheWrite) {
  const stat = await fsp.stat(pdfPath)
  const cached = await cacheRead()
  if (cached && cached.source && cached.source.size === stat.size && cached.source.mtimeMs === stat.mtimeMs) {
    return cached
  }
  const value = await extractText(pdfPath)
  const next = { ...value, source: { path: pdfPath, size: stat.size, mtimeMs: stat.mtimeMs } }
  await cacheWrite(next)
  return next
}

/** 在已缓存的块里做大小写不敏感的全文检索，返回页码与命中块。 */
export function searchText(cached, query, limit = 60) {
  const needle = String(query || '').toLowerCase().trim()
  if (!needle) return []
  const hits = []
  for (const page of cached.pages || []) {
    for (const block of page.blocks || []) {
      const text = String(block.text || '')
      const at = text.toLowerCase().indexOf(needle)
      if (at < 0) continue
      hits.push({
        page: page.n,
        text: text.length > 240 ? text.slice(Math.max(0, at - 80), at + 160) + '…' : text,
        rect: { x: block.x, y: block.y, x2: block.x2, y2: block.y2 },
      })
      if (hits.length >= limit) return hits
    }
  }
  return hits
}
