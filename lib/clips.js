/**
 * 区域截图与公式索引服务（Epic 2B）：
 *   - 区域裁剪截图（复用 lib/pdf.js cropRegion / 常驻 PyMuPDF worker），原子落盘至 papers/<id>/clips/<clipId>.png；
 *   - 可选创建/追加带 [p.N] 回链与相对图片路径的研读笔记（兼容 Markdown / Obsidian 导出）；
 *   - 从 doc.json 提取行间与行内公式，分配稳定 formulaId 并支持大小写不敏感 LaTeX 子串检索。
 */
import { createHash, randomBytes } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as store from './store.js'
import { cropRegion } from './pdf.js'
import { paperCitation } from './paper-context.js'
import { tidyFormulaLatex } from './layout-ir.js'

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const DEFAULT_SCALE = 2.2
const MIN_SCALE = 0.5
const MAX_SCALE = 4.0

function makeClipId() {
  return 'clip-' + Date.now().toString(36) + '-' + randomBytes(4).toString('hex')
}

function validatePage(page) {
  const n = typeof page === 'number' ? page : Number(page)
  if (!Number.isInteger(n) || n < 1) {
    throw new Error('页码（page）必须是 >= 1 的整数')
  }
  return n
}

function validateBbox(bbox) {
  let raw
  if (Array.isArray(bbox)) {
    if (bbox.length !== 4) throw new Error('bbox 必须是包含 4 个归一化坐标的数组 [x0, y0, x1, y1]')
    raw = bbox
  } else if (bbox && typeof bbox === 'object') {
    raw = [bbox.x0, bbox.y0, bbox.x1, bbox.y1]
  } else {
    throw new Error('bbox 必须是 [x0, y0, x1, y1]')
  }
  const nums = raw.map((v) => (typeof v === 'number' ? v : Number.NaN))
  if (nums.some((v) => !Number.isFinite(v))) {
    throw new Error('bbox 坐标必须是有限数字')
  }
  const [x0, y0, x1, y1] = nums
  if (x0 < 0 || y0 < 0 || x1 > 1 || y1 > 1) {
    throw new Error('bbox 坐标必须归一化在 [0, 1] 范围内')
  }
  if (!(x1 > x0) || !(y1 > y0)) {
    throw new Error('bbox 必须具有正面积（x1 > x0 且 y1 > y0）')
  }
  return [x0, y0, x1, y1]
}

function validateScale(scale) {
  if (scale === undefined || scale === null || scale === '') return DEFAULT_SCALE
  const n = typeof scale === 'number' ? scale : Number(scale)
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error('scale 必须是大于 0 的有限数字')
  }
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, n))
}

function sanitizeInlineText(value, maxLen = 200) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/<!--|-->/g, '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

function sanitizeCaption(value, fallback) {
  const cleaned = sanitizeInlineText(value, 160).replace(/[\[\]]/g, '').trim()
  return cleaned || fallback
}

export function clipUrl(id, clipId) {
  return '/paper-workbench/api/clip?id=' + encodeURIComponent(id) + '&clipId=' + encodeURIComponent(clipId)
}

function shapeClipItem(id, item) {
  return {
    id,
    clipId: item.clipId,
    page: Number(item.page) || 1,
    bbox: Array.isArray(item.bbox) ? item.bbox : null,
    scale: Number(item.scale) || DEFAULT_SCALE,
    width: Number(item.width) || 0,
    height: Number(item.height) || 0,
    size: Number(item.size) || 0,
    caption: typeof item.caption === 'string' ? item.caption : '',
    text: typeof item.text === 'string' ? item.text : '',
    url: clipUrl(id, item.clipId),
    createdAt: item.createdAt || null,
  }
}

/**
 * 裁剪论文页面指定归一化区域并原子保存为 PNG，可选创建或追加研读笔记。
 *
 * @returns {Promise<{ clipId: string, page: number, url: string, width: number, height: number, size: number, text?: string, note?: object }>}
 */
export async function saveClip({ id, page, bbox, scale, noteTitle, caption, saveToNote = false } = {}) {
  const safeId = store.assertId(id)
  const pageNum = validatePage(page)
  const [x0, y0, x1, y1] = validateBbox(bbox)
  const boundedScale = validateScale(scale)
  const resolved = await store.resolvePdf(safeId)

  const clipId = makeClipId()
  const safeCaption = sanitizeCaption(caption, `第 ${pageNum} 页区域截图`)
  const url = clipUrl(safeId, clipId)

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-clip-'))
  const tmpPng = path.join(tmpDir, clipId + '.png')
  let cropped
  let pngBuffer
  try {
    cropped = await cropRegion(resolved.path, pageNum, { x0, y0, x1, y1 }, tmpPng, boundedScale)
    pngBuffer = await fsp.readFile(tmpPng)
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }

  if (!pngBuffer || pngBuffer.length < PNG_MAGIC.length || !pngBuffer.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    throw new Error('区域裁剪未生成有效的 PNG 图片')
  }

  const cleanText = sanitizeInlineText(cropped.text || '', 2000)
  await store.writeClip(safeId, clipId, pngBuffer, {
    page: pageNum,
    bbox: [x0, y0, x1, y1],
    scale: boundedScale,
    width: Number(cropped.width) || 0,
    height: Number(cropped.height) || 0,
    caption: safeCaption,
    text: cleanText,
    url,
  })

  let note
  if (saveToNote) {
    const backlink = `[p.${pageNum}](${paperCitation({ paperId: safeId, page: pageNum })})`
    const clipBlock = [
      `- ${backlink} · \`${clipId}\``,
      '',
      `![${safeCaption}](${url})`,
    ].join('\n')
    const explicitTitle = sanitizeInlineText(noteTitle || '', 200)
    const existingNotes = await store.readStudyNotes(safeId)
    const matched = explicitTitle ? existingNotes.find((sn) => sn.title === explicitTitle) : null

    const clipEntry = { clipId, page: pageNum, url, caption: safeCaption }
    if (matched) {
      const prevClips = Array.isArray(matched.payload && matched.payload.clips) ? matched.payload.clips : []
      const nextMarkdown = matched.markdown.includes(clipId)
        ? matched.markdown
        : matched.markdown + '\n\n' + clipBlock
      const { saved } = await store.saveStudyNote(safeId, {
        id: matched.id,
        title: matched.title,
        scope: matched.scope || 'figure',
        sectionId: matched.sectionId || null,
        page: matched.page || pageNum,
        blockId: matched.blockId || null,
        anchorQuote: matched.anchorQuote || cleanText.slice(0, 500),
        markdown: nextMarkdown,
        payload: {
          ...(matched.payload && typeof matched.payload === 'object' ? matched.payload : {}),
          kind: 'clip',
          clipId,
          page: pageNum,
          bbox: [x0, y0, x1, y1],
          url,
          clips: [...prevClips, clipEntry],
        },
        createdAt: matched.createdAt || undefined,
      })
      note = saved
    } else {
      const title = explicitTitle || `区域截图（p.${pageNum}）`
      const { saved } = await store.saveStudyNote(safeId, {
        title,
        scope: 'figure',
        page: pageNum,
        anchorQuote: cleanText.slice(0, 500),
        markdown: clipBlock,
        payload: {
          kind: 'clip',
          clipId,
          page: pageNum,
          bbox: [x0, y0, x1, y1],
          url,
          clips: [clipEntry],
        },
      })
      note = saved
    }
  }

  return {
    clipId,
    page: pageNum,
    url,
    width: Number(cropped.width) || 0,
    height: Number(cropped.height) || 0,
    size: pngBuffer.length,
    ...(cleanText ? { text: cleanText } : {}),
    ...(note ? { note } : {}),
  }
}

/** 列出指定论文的全部区域截图（兼容传字符串 id 或 { id }）。 */
export async function listClips(idOrArgs) {
  const rawId = idOrArgs && typeof idOrArgs === 'object' ? idOrArgs.id : idOrArgs
  const safeId = store.assertId(rawId)
  const items = await store.listClips(safeId)
  return {
    paperId: safeId,
    clips: items.map((item) => shapeClipItem(safeId, item)),
  }
}

/** 删除指定论文的一张区域截图（兼容传 (id, clipId) 或 ({ id, clipId })）。 */
export async function deleteClip(idOrArgs, clipIdArg) {
  const isObj = idOrArgs && typeof idOrArgs === 'object' && clipIdArg === undefined
  const rawId = isObj ? idOrArgs.id : idOrArgs
  const rawClipId = isObj ? idOrArgs.clipId : clipIdArg
  const result = await store.deleteClip(rawId, rawClipId)
  return {
    paperId: result.id,
    clipId: result.clipId,
    removed: result.removed,
  }
}

// ---------------------------------------------------------------- 公式提取与检索

function decodeHtmlEntities(text) {
  return String(text ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&#x2F;/gi, '/')
    .replace(/&amp;/g, '&')
}

function stripOuterDelimiters(raw) {
  let s = String(raw ?? '').trim()
  let displayHint = null
  if (s.startsWith('$$') && s.endsWith('$$') && s.length >= 4) {
    s = s.slice(2, -2).trim()
    displayHint = true
  } else if (s.startsWith('\\[') && s.endsWith('\\]') && s.length >= 4) {
    s = s.slice(2, -2).trim()
    displayHint = true
  } else if (s.startsWith('\\(') && s.endsWith('\\)') && s.length >= 4) {
    s = s.slice(2, -2).trim()
    displayHint = false
  } else if (s.startsWith('$') && s.endsWith('$') && s.length >= 2) {
    s = s.slice(1, -1).trim()
    displayHint = false
  }
  return { inner: s, displayHint }
}

function cleanFormulaTex(raw) {
  const { inner, displayHint } = stripOuterDelimiters(raw)
  const tex = tidyFormulaLatex(inner)
  return { tex, displayHint }
}

function stableFormulaId(paperId, paragraphKey, occurrence, display, tex) {
  const digest = createHash('sha1')
    .update([paperId, paragraphKey, String(occurrence), display ? 'D' : 'I', tex].join('\0'))
    .digest('hex')
    .slice(0, 12)
  return 'f-' + digest
}

function collapseSnippet(text, maxLen = 200) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (s.length <= maxLen) return s
  return s.slice(0, maxLen).trim() + '…'
}

function sliceContext(text, start, end, radius = 80) {
  const s = String(text ?? '')
  const left = Math.max(0, start - radius)
  const right = Math.min(s.length, end + radius)
  const body = s.slice(left, right).replace(/\s+/g, ' ').trim()
  return (left > 0 ? '…' : '') + body + (right < s.length ? '…' : '')
}

function stripHtmlTags(html) {
  return decodeHtmlEntities(String(html ?? '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function neighborFormulaContext(paragraphs, index, sectionId) {
  const parts = []
  for (let i = index - 1; i >= 0; i -= 1) {
    const prev = paragraphs[i]
    if (!prev || (sectionId && prev.section && prev.section !== sectionId)) break
    if (prev.kind === 'formula' || !prev.text) continue
    parts.push(collapseSnippet(prev.text, 110))
    break
  }
  for (let i = index + 1; i < paragraphs.length; i += 1) {
    const next = paragraphs[i]
    if (!next || (sectionId && next.section && next.section !== sectionId)) break
    if (next.kind === 'formula' || !next.text) continue
    parts.push(collapseSnippet(next.text, 110))
    break
  }
  return parts.join(' … ')
}

function isPlainCurrency(inner) {
  return /^\d+(?:[.,]\d+)?(?:\s*(?:[-–—,/]|\)|and|or|to|vs\.?))?$/i.test(String(inner || '').trim())
}

// 统一按文档从左到右扫描：$$...$$ → \[...\] → \(...\) → $...$
const MATH_TOKEN_RE =
  /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<!\\)\$(?!\s)([^$\n]{1,1000}?)(?<!\\)(?<!\s)\$/g
const DATA_TEX_ATTR_RE = /<([a-z0-9-]+)([^>]*?)\bdata-tex\s*=\s*(?:"([^"]*)"|'([^']*)')([^>]*)>/gi

function extractTagNumber(tex) {
  const m = /\\tag\*?\{([^{}]{1,24})\}/.exec(String(tex || ''))
  return m ? m[1].trim() : ''
}

function extractInlineAndDisplayFromText(text) {
  const source = String(text ?? '')
  const out = []
  MATH_TOKEN_RE.lastIndex = 0
  let match
  while ((match = MATH_TOKEN_RE.exec(source)) !== null) {
    let raw = ''
    let display = false
    if (match[1] !== undefined) {
      raw = match[1]
      display = true
    } else if (match[2] !== undefined) {
      raw = match[2]
      display = true
    } else if (match[3] !== undefined) {
      raw = match[3]
      display = false
    } else if (match[4] !== undefined) {
      if (isPlainCurrency(match[4])) continue
      raw = match[4]
      display = false
    }
    const { tex } = cleanFormulaTex(raw)
    if (!tex) continue
    out.push({
      display,
      tex,
      context: sliceContext(source, match.index, match.index + match[0].length),
    })
  }
  return out
}

function extractDataTexFromHtml(html, fallbackText) {
  const source = String(html ?? '')
  if (!source || !/data-tex/i.test(source)) return []
  const out = []
  const plainContext = collapseSnippet(fallbackText || stripHtmlTags(source), 200)
  DATA_TEX_ATTR_RE.lastIndex = 0
  let match
  while ((match = DATA_TEX_ATTR_RE.exec(source)) !== null) {
    const tagAttrs = (match[2] || '') + ' ' + (match[5] || '')
    const rawAttr = decodeHtmlEntities(match[3] !== undefined ? match[3] : match[4] || '')
    const { tex, displayHint } = cleanFormulaTex(rawAttr)
    if (!tex) continue
    const display = displayHint !== null
      ? displayHint
      : /\bpara-latex\b|\bdisplay-math\b/i.test(tagAttrs)
    out.push({
      display,
      tex,
      context: plainContext,
    })
  }
  return out
}

/**
 * 从论文 doc.json 提取全部行间与行内公式，并支持大小写不敏感 LaTeX 子串检索。
 *
 * @returns {Promise<{ paperId: string, total: number, matched: number, formulas: Array<object> }>}
 */
export async function listPaperFormulas({ id, query = '' } = {}) {
  const safeId = store.assertId(id)
  const doc = await store.readDoc(safeId)
  if (!doc) {
    await store.getMeta(safeId)
    return { paperId: safeId, total: 0, matched: 0, formulas: [] }
  }

  const sections = Array.isArray(doc.sections) ? doc.sections : []
  const sectionById = new Map(sections.map((s) => [s.id, s]))
  const paragraphs = Array.isArray(doc.paragraphs) ? doc.paragraphs : []
  const all = []

  for (let pIdx = 0; pIdx < paragraphs.length; pIdx += 1) {
    const p = paragraphs[pIdx]
    if (!p || typeof p !== 'object') continue
    const sectionId = p.section ? String(p.section) : null
    const sectionTitle = (sectionId && sectionById.get(sectionId) && sectionById.get(sectionId).title) || ''
    const page = Math.max(1, Math.round(Number(p.page) || 1))
    const blockId = typeof p.blockId === 'string' && p.blockId ? p.blockId : null
    const paraKey = String(p.hash || p.id || ('idx-' + pIdx))
    let eqNum = typeof p.equationNumber === 'string' ? p.equationNumber.trim() : ''
    let occ = 0

    if (p.kind === 'formula') {
      const candidate = (typeof p.latex === 'string' && p.latex.trim())
        ? p.latex
        : (typeof p.text === 'string' ? p.text : '')
      let { tex } = cleanFormulaTex(candidate)
      if (!tex && typeof p.html === 'string') {
        const fromHtml = extractDataTexFromHtml(p.html, p.text)
        if (fromHtml.length > 0) tex = fromHtml[0].tex
      }
      if (!tex) continue
      if (!eqNum) eqNum = extractTagNumber(tex)
      const neighborCtx = neighborFormulaContext(paragraphs, pIdx, sectionId)
      const context = neighborCtx || collapseSnippet(p.text || tex, 200)
      all.push({
        formulaId: stableFormulaId(safeId, paraKey, occ, true, tex),
        sectionId,
        sectionTitle,
        page,
        blockId,
        equationNumber: eqNum,
        display: true,
        tex,
        context,
      })
      continue
    }

    const fromText = extractInlineAndDisplayFromText(p.text)
    const seenCounts = new Map()
    for (const item of fromText) {
      const sig = (item.display ? 'D' : 'I') + '\0' + item.tex
      seenCounts.set(sig, (seenCounts.get(sig) || 0) + 1)
      const itemEqNum = item.display ? (eqNum || extractTagNumber(item.tex)) : ''
      all.push({
        formulaId: stableFormulaId(safeId, paraKey, occ++, item.display, item.tex),
        sectionId,
        sectionTitle,
        page,
        blockId,
        equationNumber: itemEqNum,
        display: item.display,
        tex: item.tex,
        context: item.context,
      })
    }

    const htmlSources = []
    if (typeof p.html === 'string' && p.html) htmlSources.push(p.html)
    if (typeof p.text === 'string' && /data-tex\s*=/i.test(p.text)) htmlSources.push(p.text)
    for (const src of htmlSources) {
      const fromDataTex = extractDataTexFromHtml(src, p.text)
      for (const item of fromDataTex) {
        const sig = (item.display ? 'D' : 'I') + '\0' + item.tex
        const remaining = seenCounts.get(sig) || 0
        if (remaining > 0) {
          seenCounts.set(sig, remaining - 1)
          continue
        }
        const itemEqNum = item.display ? (eqNum || extractTagNumber(item.tex)) : ''
        all.push({
          formulaId: stableFormulaId(safeId, paraKey, occ++, item.display, item.tex),
          sectionId,
          sectionTitle,
          page,
          blockId,
          equationNumber: itemEqNum,
          display: item.display,
          tex: item.tex,
          context: item.context,
        })
      }
    }
  }

  const needle = String(query ?? '').trim().toLowerCase()
  const formulas = needle
    ? all.filter((item) => item.tex.toLowerCase().includes(needle))
    : all

  return {
    paperId: safeId,
    total: all.length,
    matched: formulas.length,
    formulas,
  }
}
