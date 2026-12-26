/**
 * 文献引用解析、格式化、Zotero 只读导入与多格式导出（零外部依赖）。
 *
 * 设计要点：
 *   - 纯 Node.js 内置模块实现 BibTeX / RIS 解析与 GB/T 7714-2015 / APA 7th / IEEE / BibTeX / RIS 格式化，
 *     Node 20+ 全功能可用；
 *   - Zotero SQLite 读取通过动态 import('node:sqlite') 按需加载（需 Node >= 22.5），不可用时给出清晰可操作
 *     的中文错误提示，不阻断 BibTeX / RIS 功能；
 *   - 安全红线：绝不直接打开用户原版 zotero.sqlite！严格校验路径与扩展名后，复制到 os.tmpdir() 独立临时目录
 *     （连同 -wal/-shm，若 -shm 被宿主占用则跳过）并以 { readOnly: true } 打开副本，finally 必定清理；
 *   - 复用 lib/arxiv.js 的 DOI / arXiv ID 归一化与 lib/store.js 的入库查重，不覆盖用户现有 PDF。
 */
import { createHash } from 'node:crypto'
import { createReadStream, promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { normalizeArxivId, normalizeDoi } from './arxiv.js'

export const CITATION_FORMATS = Object.freeze(['bibtex', 'ris', 'gbt7714', 'apa', 'ieee'])
const IMPORT_FORMATS = Object.freeze(['bibtex', 'ris'])

const STANDARD_BIB_MONTHS = Object.freeze({
  jan: 'January',
  feb: 'February',
  mar: 'March',
  apr: 'April',
  may: 'May',
  jun: 'June',
  jul: 'July',
  aug: 'August',
  sep: 'September',
  oct: 'October',
  nov: 'November',
  dec: 'December',
})

const BIB_STOP_WORDS = new Set([
  'a', 'an', 'the', 'on', 'in', 'of', 'for', 'to', 'with', 'and', 'or', 'by', 'from', 'at', 'as', 'into', 'via',
])

const NAME_PARTICLES = new Set([
  'van', 'von', 'de', 'del', 'della', 'der', 'den', 'la', 'le', 'di', 'da', 'dos', 'das', 'du', 'des', 'ten', 'ter',
])

const NAME_SUFFIXES = new Set(['jr', 'jr.', 'sr', 'sr.', 'ii', 'iii', 'iv', 'phd', 'md'])

const CORPORATE_RE = /\b(research|labs?|team|group|institute|university|foundation|organi[sz]ation|consortium|corporation|company|inc\.?|ltd\.?|llc|gmbh|openai|deepmind|anthropic|google|microsoft|meta|ieee|acm|association|society|committee|working\s+group|project|center|centre)\b/i

const CJK_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/

const ACCENT_MARKS = {
  "'": '\u0301',
  '`': '\u0300',
  '^': '\u0302',
  '"': '\u0308',
  '~': '\u0303',
  '=': '\u0304',
  '.': '\u0307',
  c: '\u0327',
  v: '\u030C',
  u: '\u0306',
  H: '\u030B',
  r: '\u030A',
  k: '\u0328',
  d: '\u0323',
  b: '\u0331',
}

const NAMED_LATEX_CHARS = {
  aa: 'å',
  AA: 'Å',
  ae: 'æ',
  AE: 'Æ',
  oe: 'œ',
  OE: 'Œ',
  o: 'ø',
  O: 'Ø',
  l: 'ł',
  L: 'Ł',
  ss: 'ß',
  SS: 'ẞ',
  dh: 'ð',
  DH: 'Ð',
  th: 'þ',
  TH: 'Þ',
  i: 'ı',
  j: 'ȷ',
}

const RIS_TYPE_MAP = {
  JOUR: 'article',
  EJOUR: 'article',
  JFULL: 'article',
  MGZN: 'article',
  NEWS: 'article',
  CONF: 'inproceedings',
  CPAPER: 'inproceedings',
  BOOK: 'book',
  EDBOOK: 'book',
  CHAP: 'incollection',
  THES: 'phdthesis',
  RPRT: 'techreport',
  ELEC: 'online',
  WEB: 'online',
  ICOMM: 'online',
  UNPB: 'unpublished',
  PREP: 'unpublished',
  GEN: 'misc',
  MISC: 'misc',
}

const ZOTERO_TYPE_MAP = {
  journalArticle: 'article',
  magazineArticle: 'article',
  newspaperArticle: 'article',
  conferencePaper: 'inproceedings',
  book: 'book',
  bookSection: 'incollection',
  thesis: 'phdthesis',
  report: 'techreport',
  preprint: 'unpublished',
  manuscript: 'unpublished',
  webpage: 'online',
  blogPost: 'online',
  forumPost: 'online',
  document: 'misc',
}

function collapseSpaces(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function stripWrappingBraces(text) {
  let s = String(text ?? '').trim()
  while (s.length >= 2 && s.startsWith('{') && s.endsWith('}')) {
    let depth = 0
    let wrapsAll = true
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i]
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0 && i < s.length - 1) {
          wrapsAll = false
          break
        }
      }
    }
    if (!wrapsAll || depth !== 0) break
    s = s.slice(1, -1).trim()
  }
  return s
}

function hasOuterBraces(text) {
  const s = String(text ?? '').trim()
  if (s.length < 2 || !s.startsWith('{') || !s.endsWith('}')) return false
  let depth = 0
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i === s.length - 1
    }
  }
  return false
}

function applyAccent(mark, base) {
  const combining = ACCENT_MARKS[mark]
  if (!combining || !base) return base
  const letter = base === '\\i' ? 'i' : base === '\\j' ? 'j' : base
  return (letter + combining).normalize('NFC')
}

function decodeLatexSegment(segment) {
  if (!segment) return ''
  const LBRACE = '\uE001'
  const RBRACE = '\uE002'
  const TILDE = '\uE003'
  const BACKSLASH = '\uE004'

  let s = String(segment)
  // 先保护显式转义符号，避免后续去花括号误伤
  s = s
    .replace(/\\textbackslash(?:\{\}|\s*(?![a-zA-Z]))/g, BACKSLASH)
    .replace(/\\textasciitilde(?:\{\}|\s*(?![a-zA-Z]))/g, TILDE)
    .replace(/\\\{/g, LBRACE)
    .replace(/\\\}/g, RBRACE)
    .replace(/\\&/g, '&')
    .replace(/\\%/g, '%')
    .replace(/\\\$/g, '$')
    .replace(/\\#/g, '#')
    .replace(/\\_/g, '_')

  // 带符号重音：\'e, \'{\i}, \"u, \~n, \`a, \^o, \={a}, \.{z}
  s = s.replace(/\\(['"`^~=.])\s*(?:\{(\\[ij]|[a-zA-Z])\}|(\\[ij]|[a-zA-Z]))/g, (_, mark, braced, bare) => {
    return applyAccent(mark, braced || bare)
  })
  // 空花括号重音如 \~{} -> ~
  s = s.replace(/\\~(?:\{\}| )/g, TILDE).replace(/\\\^(?:\{\}| )/g, '^')

  // 字母重音命令：\c{c}, \c c, \v{s}, \u{g}, \H{o}, \r{a}, \k{a}, \d{t}, \b{t}
  s = s.replace(/\\([cvuHrkdb])(?:\s*\{(\\[ij]|[a-zA-Z])\}|\s+(\\[ij]|[a-zA-Z]))/g, (_, mark, braced, bare) => {
    return applyAccent(mark, braced || bare)
  })

  // 命名拉丁字母：{\aa}, \aa, \ae, \oe, \o, \l, \ss 等
  s = s.replace(/\\(aa|AA|ae|AE|oe|OE|ss|SS|dh|DH|th|TH|o|O|l|L|i|j)(?:\{\}|(?![a-zA-Z]))\s*/g, (_, cmd) => {
    return NAMED_LATEX_CHARS[cmd] || cmd
  })

  // 连字符、引号与不换行空格
  s = s
    .replace(/---/g, '—')
    .replace(/--/g, '–')
    .replace(/``/g, '“')
    .replace(/''/g, '”')
    .replace(/~/g, ' ')

  // 去掉剩余分组花括号
  s = s.replace(/[{}]/g, '')

  return s
    .replaceAll(LBRACE, '{')
    .replaceAll(RBRACE, '}')
    .replaceAll(TILDE, '~')
    .replaceAll(BACKSLASH, '\\')
}

/**
 * 解码 BibTeX / LaTeX 文本中的重音转义、特殊字符和分组花括号，同时保留 `$...$` 数学环境原样。
 */
export function decodeLatexText(text) {
  if (typeof text !== 'string') return ''
  const parts = []
  let i = 0
  let plainStart = 0
  while (i < text.length) {
    if (text[i] === '$' && (i === 0 || text[i - 1] !== '\\')) {
      const close = findClosingMathDollar(text, i + 1)
      if (close > i) {
        if (i > plainStart) parts.push(decodeLatexSegment(text.slice(plainStart, i)))
        parts.push(text.slice(i, close + 1))
        i = close + 1
        plainStart = i
        continue
      }
    }
    i += 1
  }
  if (plainStart < text.length) parts.push(decodeLatexSegment(text.slice(plainStart)))
  return collapseSpaces(parts.join(''))
}

function findClosingMathDollar(text, start) {
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === '$' && text[i - 1] !== '\\') return i
  }
  return -1
}

function normalizePersonalName(raw) {
  const cleaned = collapseSpaces(raw)
  if (!cleaned) return ''
  if (!cleaned.includes(',')) return cleaned
  const parts = cleaned.split(',').map((part) => collapseSpaces(part)).filter(Boolean)
  if (parts.length === 2) {
    return collapseSpaces(`${parts[1]} ${parts[0]}`)
  }
  if (parts.length === 3) {
    // Last, Jr., First -> First Last Jr.
    return collapseSpaces(`${parts[2]} ${parts[0]} ${parts[1]}`)
  }
  return cleaned
}

function splitBibAuthors(rawAuthor) {
  const text = String(rawAuthor ?? '').trim()
  if (!text) return []

  const chunks = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') depth = Math.max(0, depth - 1)
    else if (depth === 0 && /\s/.test(ch)) {
      const rest = text.slice(i)
      const match = /^\s+and\s+/i.exec(rest)
      if (match) {
        chunks.push(text.slice(start, i))
        i += match[0].length - 1
        start = i + 1
      }
    }
  }
  chunks.push(text.slice(start))

  const authors = []
  for (const rawChunk of chunks) {
    const trimmed = rawChunk.trim()
    if (!trimmed) continue
    const corporate = hasOuterBraces(trimmed)
    const decoded = decodeLatexText(corporate ? stripWrappingBraces(trimmed) : trimmed)
    if (!decoded) continue
    if (decoded.toLowerCase() === 'others') {
      authors.push('et al.')
      continue
    }
    authors.push(corporate ? decoded : normalizePersonalName(decoded))
  }
  return authors
}

function extractYear(raw) {
  const match = /\b(1\d{3}|20\d{2}|21\d{2})\b/.exec(String(raw ?? ''))
  return match ? match[1] : ''
}

function extractArxivFromText(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  const direct = normalizeArxivId(value)
  if (direct) return direct
  const match = /(?:arxiv\s*[:/]\s*|10\.48550\/arxiv\.)([a-z-]+(?:\.[a-z-]+)?\/\d{7}|\d{4}\.\d{4,5}(?:v\d+)?)/i.exec(value)
  if (!match) return ''
  return normalizeArxivId(match[1]) || ''
}

function normalizePages(raw) {
  const cleaned = collapseSpaces(raw)
  if (!cleaned) return ''
  return cleaned.replace(/\s*[-–—]{1,3}\s*/g, '-')
}

function splitKeywords(raw) {
  if (!raw) return []
  const list = Array.isArray(raw) ? raw : String(raw).split(/[,;]+/)
  const seen = new Set()
  const out = []
  for (const item of list) {
    const val = collapseSpaces(decodeLatexText(String(item)))
    if (!val) continue
    const key = val.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(val)
  }
  return out
}

function unescapeBibFileToken(raw) {
  return String(raw ?? '')
    .replace(/\\:/g, ':')
    .replace(/\\\\/g, '\\')
    .trim()
}

function extractPdfPathFromBibFileField(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  // Zotero / JabRef file 字段格式如 "Full Text PDF:C\:\\a\\b.pdf:application/pdf" 或多条用 ; 分隔
  const entries = []
  let current = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === '\\' && i + 1 < raw.length && raw[i + 1] === ';') {
      current += ';'
      i += 1
      continue
    }
    if (ch === ';') {
      if (current.trim()) entries.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) entries.push(current.trim())

  for (const item of entries) {
    // 按未转义的 ':' 切分，但保留 Windows 盘符如 C:\...
    const parts = []
    let buf = ''
    for (let i = 0; i < item.length; i += 1) {
      const ch = item[i]
      if (ch === '\\' && i + 1 < item.length && item[i + 1] === ':') {
        buf += ':'
        i += 1
        continue
      }
      if (ch === ':') {
        const next = item[i + 1] || ''
        // 识别盘符（如 C:\ 或 C:/）时不在此处拆段
        if (buf.length === 1 && /^[a-zA-Z]$/.test(buf) && (next === '\\' || next === '/')) {
          buf += ':'
          continue
        }
        parts.push(buf)
        buf = ''
        continue
      }
      buf += ch
    }
    parts.push(buf)

    const candidates = parts.length >= 2 ? [parts[1], ...parts] : parts
    for (const cand of candidates) {
      const candidate = unescapeBibFileToken(cand)
      if (!candidate || /^https?:\/\//i.test(candidate)) continue
      if (candidate.startsWith('file://')) {
        try {
          const local = fileURLToPath(candidate)
          if (/\.pdf$/i.test(local)) return local
        } catch {
          /* ignore invalid file URL */
        }
        continue
      }
      if (/\.pdf$/i.test(candidate)) return candidate
    }
  }
  return ''
}

function normalizeEntryType(raw) {
  const lower = String(raw || '').trim().toLowerCase()
  if (!lower) return 'misc'
  if (lower === 'conference') return 'inproceedings'
  if (lower === 'electronic' || lower === 'www') return 'online'
  return lower
}

function buildNormalizedEntry({
  citekey = '',
  entryType = 'misc',
  title = '',
  authors = [],
  year = '',
  venue = '',
  journal = '',
  booktitle = '',
  publisher = '',
  volume = '',
  number = '',
  pages = '',
  doi = '',
  arxivId = '',
  url = '',
  abstract = '',
  keywords = [],
  pdfPath = '',
  collection,
  rawType,
}) {
  const entry = {
    citekey: String(citekey || '').trim(),
    entryType: normalizeEntryType(entryType),
    title: collapseSpaces(title),
    authors: Array.isArray(authors) ? authors.map(collapseSpaces).filter(Boolean) : [],
    year: extractYear(year),
    venue: collapseSpaces(venue || journal || booktitle || publisher),
    journal: collapseSpaces(journal),
    booktitle: collapseSpaces(booktitle),
    publisher: collapseSpaces(publisher),
    volume: collapseSpaces(volume),
    number: collapseSpaces(number),
    pages: normalizePages(pages),
    doi: normalizeDoi(String(doi || '')) || '',
    arxivId: normalizeArxivId(String(arxivId || '')) || '',
    url: collapseSpaces(url),
    abstract: collapseSpaces(abstract),
    keywords: Array.isArray(keywords) ? keywords.map(collapseSpaces).filter(Boolean) : [],
    pdfPath: String(pdfPath || '').trim(),
  }
  if (Array.isArray(collection)) entry.collection = collection
  if (rawType) entry.rawType = rawType
  return entry
}

/* ------------------------------------------------------------------ BibTeX 解析 */

function lineAt(text, offset) {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1
  }
  return line
}

function skipBibWsAndComments(text, pos) {
  let i = pos
  while (i < text.length) {
    const ch = text[i]
    if (/\s/.test(ch)) {
      i += 1
      continue
    }
    if (ch === '%') {
      while (i < text.length && text[i] !== '\n') i += 1
      continue
    }
    break
  }
  return i
}

function scanBalancedBlock(text, openIndex, trackQuotes = true) {
  const openCh = text[openIndex]
  const closeCh = openCh === '{' ? '}' : openCh === '(' ? ')' : ''
  if (!closeCh) return { ok: false, end: openIndex, inner: '' }

  let depth = 0
  let inQuote = false
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (trackQuotes && ch === '"' && depth === 1 && openCh === '{') {
      inQuote = !inQuote
      continue
    }
    if (!inQuote) {
      if (ch === openCh) depth += 1
      else if (ch === closeCh) {
        depth -= 1
        if (depth === 0) {
          return { ok: true, end: i + 1, inner: text.slice(openIndex + 1, i) }
        }
      }
    }
  }
  return { ok: false, end: text.length, inner: text.slice(openIndex + 1) }
}

function parseBibValueExpr(src, pos, macros, warnings, baseOffset) {
  let i = skipBibWsAndComments(src, pos)
  const parts = []
  let anyPart = false

  while (i < src.length) {
    i = skipBibWsAndComments(src, i)
    if (i >= src.length) break
    const ch = src[i]

    if (ch === '{') {
      let depth = 1
      let j = i + 1
      while (j < src.length && depth > 0) {
        if (src[j] === '\\') {
          j += 2
          continue
        }
        if (src[j] === '{') depth += 1
        else if (src[j] === '}') depth -= 1
        j += 1
      }
      if (depth > 0) {
        warnings.push(`BibTeX 第 ${lineAt(src, i) + baseOffset} 行字段花括号未闭合`)
        return { ok: false, end: src.length, value: parts.join('') }
      }
      parts.push(src.slice(i + 1, j - 1))
      anyPart = true
      i = j
    } else if (ch === '"') {
      let depth = 0
      let j = i + 1
      let closed = false
      while (j < src.length) {
        const c = src[j]
        if (c === '\\') {
          j += 2
          continue
        }
        if (c === '{') depth += 1
        else if (c === '}') depth = Math.max(0, depth - 1)
        else if (c === '"' && depth === 0) {
          closed = true
          j += 1
          break
        }
        j += 1
      }
      if (!closed) {
        warnings.push(`BibTeX 第 ${lineAt(src, i) + baseOffset} 行字段引号未闭合`)
        return { ok: false, end: src.length, value: parts.join('') }
      }
      parts.push(src.slice(i + 1, j - 1))
      anyPart = true
      i = j
    } else {
      const m = /^[a-zA-Z0-9_.:-]+/.exec(src.slice(i))
      if (!m) break
      const token = m[0]
      i += token.length
      if (/^\d+$/.test(token)) {
        parts.push(token)
      } else {
        const key = token.toLowerCase()
        if (macros.has(key)) parts.push(macros.get(key))
        else if (Object.hasOwn(STANDARD_BIB_MONTHS, key)) parts.push(STANDARD_BIB_MONTHS[key])
        else parts.push(token)
      }
      anyPart = true
    }

    i = skipBibWsAndComments(src, i)
    if (src[i] === '#') {
      i += 1
      continue
    }
    break
  }

  return { ok: anyPart, end: i, value: parts.join('') }
}

function parseBibFields(body, macros, warnings, baseOffset, contextLabel) {
  const fields = {}
  let i = 0
  while (i < body.length) {
    i = skipBibWsAndComments(body, i)
    while (i < body.length && body[i] === ',') {
      i += 1
      i = skipBibWsAndComments(body, i)
    }
    if (i >= body.length) break

    const nameMatch = /^([a-zA-Z0-9_.:-]+)/.exec(body.slice(i))
    if (!nameMatch) {
      const line = lineAt(body, i) + baseOffset
      warnings.push(`BibTeX ${contextLabel}第 ${line} 行存在无法识别的字段语法，已跳过该段`)
      const nextComma = body.indexOf(',', i)
      if (nextComma < 0) break
      i = nextComma + 1
      continue
    }

    const fieldName = nameMatch[1].toLowerCase()
    i += nameMatch[1].length
    i = skipBibWsAndComments(body, i)

    if (body[i] !== '=') {
      const line = lineAt(body, i) + baseOffset
      warnings.push(`BibTeX ${contextLabel}字段 "${fieldName}"（第 ${line} 行）缺少 "="`)
      const nextComma = body.indexOf(',', i)
      if (nextComma < 0) break
      i = nextComma + 1
      continue
    }
    i += 1

    const parsed = parseBibValueExpr(body, i, macros, warnings, baseOffset)
    if (!parsed.ok) {
      const line = lineAt(body, i) + baseOffset
      warnings.push(`BibTeX ${contextLabel}字段 "${fieldName}"（第 ${line} 行）值解析失败`)
      const nextComma = body.indexOf(',', i)
      if (nextComma < 0) break
      i = nextComma + 1
      continue
    }
    fields[fieldName] = parsed.value
    i = parsed.end
  }
  return fields
}

function bibFieldsToEntry(entryType, citekey, fields) {
  const title = decodeLatexText(fields.title || fields.booktitle_title || '')
  const rawAuthor = fields.author || fields.editor || ''
  const authors = splitBibAuthors(rawAuthor)
  const year = extractYear(fields.year || fields.date || '')
  const journal = decodeLatexText(fields.journal || fields.journaltitle || '')
  const booktitle = decodeLatexText(fields.booktitle || '')
  const publisher = decodeLatexText(fields.publisher || fields.organization || fields.institution || fields.school || '')
  const series = decodeLatexText(fields.series || '')
  const venue = journal || booktitle || publisher || series
  const volume = collapseSpaces(fields.volume || '')
  const number = collapseSpaces(fields.number || fields.issue || '')
  const pages = normalizePages(fields.pages || '')
  const doi = normalizeDoi(collapseSpaces(fields.doi || '')) || ''
  const eprintPrefix = collapseSpaces(fields.archiveprefix || fields.eprinttype || '').toLowerCase()
  const arxivId =
    normalizeArxivId(collapseSpaces(fields.arxivid || '')) ||
    (fields.eprint && (!eprintPrefix || eprintPrefix === 'arxiv') ? normalizeArxivId(collapseSpaces(fields.eprint)) : null) ||
    extractArxivFromText(fields.url || '') ||
    extractArxivFromText(journal) ||
    extractArxivFromText(fields.doi || '') ||
    ''
  const url = collapseSpaces(fields.url || '')
  const abstract = decodeLatexText(fields.abstract || '')
  const keywords = splitKeywords(fields.keywords || '')
  const pdfPath =
    extractPdfPathFromBibFileField(fields.file || '') ||
    extractPdfPathFromBibFileField(fields['local-url'] || fields.localfile || fields.pdf || '')

  return buildNormalizedEntry({
    citekey,
    entryType,
    title,
    authors,
    year,
    venue,
    journal,
    booktitle,
    publisher,
    volume,
    number,
    pages,
    doi,
    arxivId,
    url,
    abstract,
    keywords,
    pdfPath,
  })
}

/**
 * 解析 BibTeX 文本，支持嵌套花括号、LaTeX 重音转义、@string 宏与 # 拼接、
 * 企业/机构作者（{OpenAI Research}）、注释与容错告警。
 */
export function parseBibtex(text) {
  if (typeof text !== 'string') throw new Error('BibTeX 内容必须是字符串')
  const source = text.replace(/^\uFEFF/, '')
  const entries = []
  const warnings = []
  const macros = new Map()

  if (source.trim() === '') return { entries, warnings }

  let pos = 0
  while (pos < source.length) {
    const atIndex = source.indexOf('@', pos)
    if (atIndex < 0) break

    // 跳过在 % 行注释里的 @
    const lineStart = source.lastIndexOf('\n', atIndex) + 1
    const linePrefix = source.slice(lineStart, atIndex)
    if (/(^|[^\\])%/.test(linePrefix)) {
      const nl = source.indexOf('\n', atIndex)
      pos = nl < 0 ? source.length : nl + 1
      continue
    }

    const typeMatch = /^@([a-zA-Z][a-zA-Z0-9_-]*)/.exec(source.slice(atIndex))
    if (!typeMatch) {
      warnings.push(`BibTeX 第 ${lineAt(source, atIndex)} 行 "@" 后缺少合法条目类型`)
      pos = atIndex + 1
      continue
    }

    const rawType = typeMatch[1]
    const entryType = rawType.toLowerCase()
    const entryLine = lineAt(source, atIndex)
    let cursor = skipBibWsAndComments(source, atIndex + typeMatch[0].length)

    if (entryType === 'comment') {
      if (source[cursor] === '{' || source[cursor] === '(') {
        const block = scanBalancedBlock(source, cursor, false)
        pos = block.end
      } else {
        const nl = source.indexOf('\n', cursor)
        pos = nl < 0 ? source.length : nl + 1
      }
      continue
    }

    if (source[cursor] !== '{' && source[cursor] !== '(') {
      warnings.push(`BibTeX @${rawType}（第 ${entryLine} 行）缺少起始定界符 "{" 或 "("`)
      pos = cursor + 1
      continue
    }

    let block = scanBalancedBlock(source, cursor, entryType !== 'preamble')
    if (!block.ok) {
      // 如果后面紧跟另一个行首 @type{，尽量截断恢复，避免吞掉后续合法条目
      const nextEntry = /\r?\n[ \t]*@[a-zA-Z][a-zA-Z0-9_-]*\s*[{(]/.exec(source.slice(cursor + 1))
      warnings.push(`BibTeX @${rawType}（第 ${entryLine} 行）定界符未闭合`)
      if (nextEntry) {
        pos = cursor + 1 + nextEntry.index + 1
      } else {
        pos = source.length
      }
      continue
    }
    pos = block.end
    const baseOffset = lineAt(source, cursor) - 1

    if (entryType === 'preamble') continue

    if (entryType === 'string') {
      const parsedMacros = parseBibFields(block.inner, macros, warnings, baseOffset, '@string ')
      for (const [k, v] of Object.entries(parsedMacros)) {
        macros.set(k.toLowerCase(), v)
      }
      continue
    }

    // 常规文献条目：先读 citekey 到第一个顶层逗号
    const inner = block.inner
    let commaIdx = -1
    let depth = 0
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i]
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '{') depth += 1
      else if (ch === '}') depth = Math.max(0, depth - 1)
      else if (ch === ',' && depth === 0) {
        commaIdx = i
        break
      }
    }

    if (commaIdx < 0) {
      warnings.push(`BibTeX @${rawType}（第 ${entryLine} 行）缺少 citekey 与字段分隔逗号`)
      continue
    }

    const citekey = collapseSpaces(inner.slice(0, commaIdx))
    if (!citekey) {
      warnings.push(`BibTeX @${rawType}（第 ${entryLine} 行）缺少 citekey`)
    } else if (/\s/.test(citekey)) {
      warnings.push(`BibTeX @${rawType}（第 ${entryLine} 行）citekey "${citekey}" 包含非法空白`)
    }

    const fieldsBody = inner.slice(commaIdx + 1)
    const keyOffset = lineAt(inner, commaIdx + 1) - 1
    const fields = parseBibFields(
      fieldsBody,
      macros,
      warnings,
      baseOffset + keyOffset,
      citekey ? `@${rawType}{${citekey}} ` : `@${rawType} `,
    )

    const entry = bibFieldsToEntry(entryType, citekey, fields)
    if (!entry.title && entry.authors.length === 0 && !entry.doi && !entry.arxivId && !entry.url) {
      warnings.push(`BibTeX 条目 ${citekey || `第 ${entryLine} 行`} 缺少标题、作者及关键标识符，已跳过`)
      continue
    }
    entries.push(entry)
  }

  if (entries.length === 0 && warnings.length === 0 && source.trim().length > 0) {
    warnings.push('未检测到有效的 BibTeX 条目')
  }

  return { entries, warnings }
}

/* ------------------------------------------------------------------ RIS 解析 */

function normalizeRisPdfPath(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  if (/^https?:\/\//i.test(s)) return ''
  if (s.startsWith('file://')) {
    try {
      const local = fileURLToPath(s)
      return /\.pdf$/i.test(local) ? local : ''
    } catch {
      return ''
    }
  }
  return /\.pdf$/i.test(s) ? s : ''
}

function finalizeRisRecord(rec) {
  const ty = String(rec.TY || 'GEN').trim().toUpperCase()
  const entryType = RIS_TYPE_MAP[ty] || 'misc'
  const title = collapseSpaces(rec.TI || rec.T1 || '')
  const authors = (rec.authors || []).map((a) => normalizePersonalName(a)).filter(Boolean)
  const year = extractYear(rec.PY || rec.Y1 || '')
  const journal = collapseSpaces(rec.JF || rec.JO || rec.JA || '')
  const booktitle = collapseSpaces(rec.T2 || rec.BT || '')
  const publisher = collapseSpaces(rec.PB || '')
  const venue = journal || booktitle || publisher
  const volume = collapseSpaces(rec.VL || '')
  const number = collapseSpaces(rec.IS || '')
  const sp = collapseSpaces(rec.SP || '')
  const ep = collapseSpaces(rec.EP || '')
  const pages = sp && ep ? `${sp}-${ep}` : sp || ep
  const doi = normalizeDoi(collapseSpaces(rec.DO || '')) || ''
  const url = collapseSpaces((rec.urls && rec.urls[0]) || '')
  const arxivId =
    extractArxivFromText(url) ||
    extractArxivFromText(rec.M1 || '') ||
    extractArxivFromText(rec.ID || '') ||
    extractArxivFromText(journal) ||
    extractArxivFromText(rec.N1 || '') ||
    ''
  const abstract = collapseSpaces(rec.AB || rec.N2 || '')
  const keywords = (rec.keywords || []).map(collapseSpaces).filter(Boolean)
  const pdfPath = rec.pdfPath || ''

  return buildNormalizedEntry({
    citekey: '',
    entryType,
    title,
    authors,
    year,
    venue,
    journal,
    booktitle,
    publisher,
    volume,
    number,
    pages,
    doi,
    arxivId,
    url,
    abstract,
    keywords,
    pdfPath,
    rawType: ty,
  })
}

/**
 * 解析 RIS 文本，支持标准标签（TY/TI/T1/AU/A1/PY/Y1/DO/JO/JF/T2/VL/IS/SP/EP/AB/N2/KW/L1/UR/ER）、
 * 多行续写以及畸形记录告警。
 */
export function parseRis(text) {
  if (typeof text !== 'string') throw new Error('RIS 内容必须是字符串')
  const source = text.replace(/^\uFEFF/, '')
  const entries = []
  const warnings = []
  if (source.trim() === '') return { entries, warnings }

  const lines = source.split(/\r?\n/)
  let current = null
  let lastTag = null

  const flush = (missingEr = false) => {
    if (!current) return
    if (missingEr) {
      warnings.push(`RIS 第 ${current.startLine} 行起的记录缺少结束标签 ER`)
    }
    const entry = finalizeRisRecord(current)
    if (entry.title || entry.authors.length > 0 || entry.doi || entry.arxivId || entry.url) {
      entries.push(entry)
    } else {
      warnings.push(`RIS 第 ${current.startLine} 行起的记录缺少标题、作者及关键标识符，已跳过`)
    }
    current = null
    lastTag = null
  }

  const appendTag = (tag, val, lineNum) => {
    if (tag === 'AU' || tag === 'A1') {
      if (val) current.authors.push(val)
      return
    }
    if (tag === 'KW') {
      if (val) current.keywords.push(val)
      return
    }
    if (tag === 'UR') {
      if (val) current.urls.push(val)
      return
    }
    if (tag === 'L1' || tag === 'L2') {
      if (!current.pdfPath) current.pdfPath = normalizeRisPdfPath(val)
      return
    }
    if (tag === 'TI' || tag === 'T1' || tag === 'AB' || tag === 'N2' || tag === 'JO' || tag === 'JF' || tag === 'T2' || tag === 'N1') {
      current[tag] = current[tag] ? `${current[tag]} ${val}` : val
      return
    }
    if (!current[tag]) current[tag] = val
    else if (val && tag !== 'TY' && tag !== 'PY' && tag !== 'Y1') {
      warnings.push(`RIS 第 ${lineNum} 行重复标签 ${tag}，已保留首个值`)
    }
  }

  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx]
    const lineNum = idx + 1
    if (rawLine.trim() === '') continue

    const tagMatch = /^([A-Z0-9]{2}) {1,2}- ?(.*)$/.exec(rawLine)
    if (tagMatch) {
      const tag = tagMatch[1]
      const val = tagMatch[2].trim()

      if (tag === 'TY') {
        if (current) flush(true)
        current = {
          startLine: lineNum,
          TY: val || 'GEN',
          authors: [],
          keywords: [],
          urls: [],
          pdfPath: '',
        }
        lastTag = 'TY'
        continue
      }

      if (!current) {
        warnings.push(`RIS 第 ${lineNum} 行在 TY 之前出现孤立标签 ${tag}`)
        continue
      }

      if (tag === 'ER') {
        flush(false)
        continue
      }

      appendTag(tag, val, lineNum)
      lastTag = tag
      continue
    }

    // 多行续写
    if (current && lastTag) {
      const cont = rawLine.trim()
      if (lastTag === 'AU' || lastTag === 'A1') {
        if (current.authors.length > 0) {
          current.authors[current.authors.length - 1] = `${current.authors[current.authors.length - 1]} ${cont}`.trim()
        }
      } else if (lastTag === 'KW') {
        if (current.keywords.length > 0) {
          current.keywords[current.keywords.length - 1] = `${current.keywords[current.keywords.length - 1]} ${cont}`.trim()
        }
      } else if (lastTag === 'UR') {
        if (current.urls.length > 0) {
          current.urls[current.urls.length - 1] = `${current.urls[current.urls.length - 1]}${cont}`.trim()
        }
      } else if (current[lastTag] !== undefined) {
        current[lastTag] = `${current[lastTag]} ${cont}`.trim()
      }
      continue
    }

    warnings.push(`RIS 第 ${lineNum} 行格式不合法，已忽略：${rawLine.slice(0, 60)}`)
  }

  if (current) flush(true)

  if (entries.length === 0 && warnings.length === 0 && source.trim().length > 0) {
    warnings.push('未检测到有效的 RIS 记录')
  }

  return { entries, warnings }
}

/* ------------------------------------------------------------------ 多格式引用生成 */

function parseAuthorName(raw) {
  const full = collapseSpaces(raw)
  if (!full) return null

  const isCjk = CJK_RE.test(full) && !full.includes(',') && !/[a-zA-Z]{2,}/.test(full)
  if (isCjk) {
    return { full, isCjk: true, isCorporate: false, family: full, given: '', initials: [] }
  }

  if (CORPORATE_RE.test(full) || /\s&\s|\sand\s/i.test(full)) {
    return { full, isCjk: false, isCorporate: true, family: full, given: '', initials: [] }
  }

  let family = ''
  let given = ''
  if (full.includes(',')) {
    const parts = full.split(',').map(collapseSpaces).filter(Boolean)
    family = parts[0] || ''
    given = parts.slice(1).join(' ')
  } else {
    const tokens = full.split(/\s+/).filter(Boolean)
    if (tokens.length === 1) {
      return { full, isCjk: false, isCorporate: false, family: tokens[0], given: '', initials: [] }
    }
    let end = tokens.length - 1
    let suffix = ''
    if (end >= 2 && NAME_SUFFIXES.has(tokens[end].toLowerCase())) {
      suffix = ' ' + tokens[end]
      end -= 1
    }
    let familyStart = end
    while (familyStart > 1 && NAME_PARTICLES.has(tokens[familyStart - 1].toLowerCase())) {
      familyStart -= 1
    }
    family = tokens.slice(familyStart, end + 1).join(' ') + suffix
    given = tokens.slice(0, familyStart).join(' ')
  }

  const initials = given
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => {
      if (part.includes('-')) {
        return part
          .split('-')
          .filter(Boolean)
          .map((sub) => sub.replace(/[^A-Za-z\u00C0-\u024F]/g, '').slice(0, 1).toUpperCase())
          .filter(Boolean)
          .join('-')
      }
      return part.replace(/[^A-Za-z\u00C0-\u024F]/g, '').slice(0, 1).toUpperCase()
    })
    .filter(Boolean)

  return { full, isCjk: false, isCorporate: false, family, given, initials }
}

function normalizeMetaForFormat(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new Error('论文元数据必须是对象')
  }
  const title = collapseSpaces(meta.title || 'Untitled')
  const authors = Array.isArray(meta.authors)
    ? meta.authors.map(collapseSpaces).filter(Boolean)
    : typeof meta.authors === 'string' && meta.authors.trim()
      ? meta.authors.split(/[,;]+/).map(collapseSpaces).filter(Boolean)
      : []
  const year = extractYear(meta.year || meta.date || '')
  const journal = collapseSpaces(meta.journal || '')
  const booktitle = collapseSpaces(meta.booktitle || '')
  const publisher = collapseSpaces(meta.publisher || '')
  const venue = collapseSpaces(meta.venue || journal || booktitle || publisher)
  const volume = collapseSpaces(meta.volume || '')
  const number = collapseSpaces(meta.number || meta.issue || '')
  const pages = normalizePages(meta.pages || '')
  const doi = normalizeDoi(String(meta.doi || '')) || ''
  const arxivId = normalizeArxivId(String(meta.arxivId || '')) || ''
  const url = collapseSpaces(meta.url || '')
  const abstract = collapseSpaces(meta.abstract || '')
  const keywords = splitKeywords(meta.keywords || meta.tags || [])
  let entryType = normalizeEntryType(meta.entryType || '')

  if (!meta.entryType) {
    if (journal) entryType = 'article'
    else if (booktitle) entryType = 'inproceedings'
    else if (venue && /\b(proc|conf|symposium|workshop|icml|neurips|iclr|cvpr|iccv|eccv|acl|emnlp|aaai|ijcai|sigir|kdd|www|chi|osdi|sosp|nsdi)\b/i.test(venue)) {
      entryType = 'inproceedings'
    } else if (venue && !/^arxiv$/i.test(venue)) {
      entryType = 'article'
    } else if (arxivId || url) {
      entryType = 'misc'
    } else {
      entryType = 'misc'
    }
  }

  return {
    citekey: collapseSpaces(meta.citekey || ''),
    entryType,
    title,
    authors,
    year,
    venue,
    journal: journal || (entryType === 'article' ? venue : ''),
    booktitle: booktitle || (entryType === 'inproceedings' || entryType === 'incollection' ? venue : ''),
    publisher,
    volume,
    number,
    pages,
    doi,
    arxivId,
    url,
    abstract,
    keywords,
  }
}

function asciiSlug(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
}

function makeCiteKey(norm) {
  if (norm.citekey) {
    const clean = norm.citekey.replace(/[^a-zA-Z0-9_.:-]/g, '')
    if (clean) return clean
  }
  const firstAuthor = norm.authors.length > 0 ? parseAuthorName(norm.authors[0]) : null
  const authorPart = firstAuthor ? asciiSlug(firstAuthor.family || firstAuthor.full) : ''
  const yearPart = norm.year || ''
  const titleWords = String(norm.title || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  const titlePart = titleWords.find((w) => !BIB_STOP_WORDS.has(w)) || titleWords[0] || ''

  const combined = `${authorPart || 'ref'}${yearPart}${titlePart}`
  if (/^[a-z0-9]+$/i.test(combined) && (authorPart || titlePart)) {
    return combined.slice(0, 48)
  }
  const hash = createHash('sha1')
    .update(`${norm.title}|${norm.year}|${norm.authors.join(',')}`)
    .digest('hex')
    .slice(0, 8)
  return `ref${yearPart || ''}${hash}`
}

function escapeBibText(text) {
  const s = String(text ?? '')
  // 保护 $...$ 数学公式，避免误转义其中的 _ 或 ^
  const parts = []
  let i = 0
  let plainStart = 0
  while (i < s.length) {
    if (s[i] === '$' && (i === 0 || s[i - 1] !== '\\')) {
      const close = findClosingMathDollar(s, i + 1)
      if (close > i) {
        if (i > plainStart) parts.push(escapeBibPlain(s.slice(plainStart, i)))
        parts.push(s.slice(i, close + 1))
        i = close + 1
        plainStart = i
        continue
      }
    }
    i += 1
  }
  if (plainStart < s.length) parts.push(escapeBibPlain(s.slice(plainStart)))
  return parts.join('')
}

function escapeBibPlain(text) {
  return String(text)
    .replace(/(?<!\\)&/g, '\\&')
    .replace(/(?<!\\)%/g, '\\%')
    .replace(/(?<!\\)#/g, '\\#')
    .replace(/(?<!\\)_/g, '\\_')
}

function formatBibtex(norm, keyOverride) {
  const key = keyOverride || makeCiteKey(norm)
  const lines = [`@${norm.entryType}{${key},`]
  const pushField = (name, val, raw = false) => {
    if (!val) return
    lines.push(`  ${name} = {${raw ? val : escapeBibText(val)}},`)
  }

  pushField('title', norm.title)
  if (norm.authors.length > 0) {
    const formattedAuthors = norm.authors.map((a) => {
      const parsed = parseAuthorName(a)
      const escaped = escapeBibText(a)
      return parsed && parsed.isCorporate ? `{${escaped}}` : escaped
    })
    pushField('author', formattedAuthors.join(' and '), true)
  }
  pushField('year', norm.year, true)
  if (norm.entryType === 'article') {
    pushField('journal', norm.journal || norm.venue)
  } else if (norm.entryType === 'inproceedings' || norm.entryType === 'incollection') {
    pushField('booktitle', norm.booktitle || norm.venue)
  } else if (norm.venue && !norm.arxivId && norm.venue !== norm.publisher) {
    pushField('howpublished', norm.venue)
  }
  pushField('publisher', norm.publisher)
  pushField('volume', norm.volume, true)
  pushField('number', norm.number, true)
  if (norm.pages) pushField('pages', norm.pages.replace(/-/g, '--'), true)
  if (norm.doi) pushField('doi', norm.doi, true)
  if (norm.arxivId) {
    pushField('eprint', norm.arxivId, true)
    pushField('archivePrefix', 'arXiv', true)
  }
  if (norm.url) pushField('url', norm.url, true)
  if (norm.abstract) pushField('abstract', norm.abstract)
  if (norm.keywords.length > 0) pushField('keywords', norm.keywords.join(', '))

  // 去掉最后一条字段末尾逗号以兼容严格 BibTeX 解析器
  if (lines.length > 1) {
    lines[lines.length - 1] = lines[lines.length - 1].replace(/,$/, '')
  }
  lines.push('}')
  return lines.join('\n')
}

function formatRis(norm) {
  let ty = 'GEN'
  if (norm.entryType === 'article') ty = 'JOUR'
  else if (norm.entryType === 'inproceedings') ty = 'CONF'
  else if (norm.entryType === 'book') ty = 'BOOK'
  else if (norm.entryType === 'incollection') ty = 'CHAP'
  else if (norm.entryType === 'phdthesis' || norm.entryType === 'mastersthesis') ty = 'THES'
  else if (norm.entryType === 'techreport') ty = 'RPRT'
  else if (norm.entryType === 'unpublished') ty = 'UNPB'
  else if (norm.entryType === 'online' || (norm.arxivId && !norm.journal && !norm.booktitle)) ty = 'ELEC'

  const lines = [`TY  - ${ty}`]
  if (norm.title) lines.push(`TI  - ${norm.title}`)
  for (const a of norm.authors) {
    const parsed = parseAuthorName(a)
    if (!parsed) continue
    if (parsed.isCjk || parsed.isCorporate || !parsed.given) {
      lines.push(`AU  - ${parsed.full}`)
    } else {
      lines.push(`AU  - ${parsed.family}, ${parsed.given}`)
    }
  }
  if (norm.year) lines.push(`PY  - ${norm.year}`)
  if (ty === 'JOUR') {
    if (norm.journal || norm.venue) lines.push(`JF  - ${norm.journal || norm.venue}`)
  } else if (ty === 'CONF' || ty === 'CHAP') {
    if (norm.booktitle || norm.venue) lines.push(`T2  - ${norm.booktitle || norm.venue}`)
  } else if (norm.venue && norm.venue !== norm.publisher) {
    lines.push(`JO  - ${norm.venue}`)
  }
  if (norm.publisher) lines.push(`PB  - ${norm.publisher}`)
  if (norm.volume) lines.push(`VL  - ${norm.volume}`)
  if (norm.number) lines.push(`IS  - ${norm.number}`)
  if (norm.pages) {
    const [sp, ep] = norm.pages.split('-')
    if (sp) lines.push(`SP  - ${sp}`)
    if (ep) lines.push(`EP  - ${ep}`)
  }
  if (norm.doi) lines.push(`DO  - ${norm.doi}`)
  const url = norm.url || (norm.arxivId ? `https://arxiv.org/abs/${norm.arxivId}` : '')
  if (url) lines.push(`UR  - ${url}`)
  if (norm.abstract) lines.push(`AB  - ${norm.abstract}`)
  for (const kw of norm.keywords) lines.push(`KW  - ${kw}`)
  lines.push('ER  - ')
  return lines.join('\n')
}

function formatGbtAuthor(parsed) {
  if (!parsed) return ''
  if (parsed.isCjk || parsed.isCorporate) return parsed.full
  const family = parsed.family.toUpperCase()
  if (parsed.initials.length === 0) return family
  return `${family} ${parsed.initials.join(' ')}`
}

function formatGbt7714(norm) {
  const hasCjk = CJK_RE.test(norm.title) || norm.authors.some((a) => CJK_RE.test(a))
  const parsedAuthors = norm.authors.map(parseAuthorName).filter(Boolean)
  let authorPart = ''
  if (parsedAuthors.length > 0) {
    const listed = parsedAuthors.slice(0, 3).map(formatGbtAuthor)
    authorPart = listed.join(', ')
    if (parsedAuthors.length > 3) {
      authorPart += hasCjk ? ', 等' : ', et al'
    }
    authorPart += '. '
  }

  let typeTag = '[J]'
  if (norm.entryType === 'inproceedings') typeTag = '[C]'
  else if (norm.entryType === 'book') typeTag = '[M]'
  else if (norm.entryType === 'phdthesis' || norm.entryType === 'mastersthesis') typeTag = '[D]'
  else if (norm.entryType === 'techreport') typeTag = '[R]'
  else if (norm.entryType === 'online' || (norm.arxivId && !norm.journal && !norm.booktitle)) typeTag = '[EB/OL]'
  else if (norm.entryType === 'misc' && !norm.venue) typeTag = norm.url ? '[EB/OL]' : '[Z]'

  const titlePart = `${norm.title}${typeTag}`
  const segments = [`${authorPart}${titlePart}`]

  if (typeTag === '[C]') {
    const conf = norm.booktitle || norm.venue
    const tail = []
    if (norm.publisher) tail.push(norm.publisher)
    const yearPages = norm.year
      ? (norm.pages ? `${norm.year}: ${norm.pages}` : norm.year)
      : (norm.pages ? norm.pages : '')
    if (yearPages) tail.push(yearPages)
    const pub = tail.join(', ')
    if (conf && pub) segments.push(`//${conf}. ${pub}`)
    else if (conf) segments.push(`//${conf}`)
    else if (pub) segments.push(`. ${pub}`)
  } else if (typeTag === '[EB/OL]') {
    const sourceLabel = norm.venue || (norm.arxivId ? `arXiv:${norm.arxivId}` : '')
    const parts = []
    if (sourceLabel) parts.push(sourceLabel)
    if (norm.year) parts.push(`(${norm.year})`)
    const link = norm.url || (norm.arxivId ? `https://arxiv.org/abs/${norm.arxivId}` : '')
    if (link) parts.push(link)
    if (parts.length > 0) segments.push(`. ${parts.join('. ')}`)
  } else {
    const pubParts = []
    const v = norm.journal || norm.venue
    if (v) pubParts.push(v)
    if (norm.year) pubParts.push(norm.year)
    let issueSeg = ''
    if (norm.volume && norm.number) issueSeg = `${norm.volume}(${norm.number})`
    else if (norm.volume) issueSeg = norm.volume
    else if (norm.number) issueSeg = `(${norm.number})`
    if (issueSeg && norm.pages) pubParts.push(`${issueSeg}: ${norm.pages}`)
    else if (issueSeg) pubParts.push(issueSeg)
    else if (norm.pages) {
      if (pubParts.length > 0) pubParts[pubParts.length - 1] += `: ${norm.pages}`
      else pubParts.push(norm.pages)
    }
    if (pubParts.length > 0) segments.push(`. ${pubParts.join(', ')}`)
  }

  let result = segments.join('')
  if (!result.endsWith('.')) result += '.'
  if (norm.doi) {
    result += ` DOI:${norm.doi}.`
  } else if (typeTag !== '[EB/OL]' && norm.url) {
    result += ` ${norm.url}.`
  }
  return result
}

function formatApaAuthor(parsed) {
  if (!parsed) return ''
  if (parsed.isCjk || parsed.isCorporate || parsed.initials.length === 0) return parsed.full
  const inits = parsed.initials
    .map((init) => (init.includes('-') ? init.split('-').map((s) => `${s}.`).join('-') : `${init}.`))
    .join(' ')
  return `${parsed.family}, ${inits}`
}

function formatApa(norm) {
  const parsedAuthors = norm.authors.map(parseAuthorName).filter(Boolean).map(formatApaAuthor)
  let authorPart = ''
  if (parsedAuthors.length === 1) {
    authorPart = `${parsedAuthors[0]} `
  } else if (parsedAuthors.length === 2) {
    authorPart = `${parsedAuthors[0]}, & ${parsedAuthors[1]} `
  } else if (parsedAuthors.length >= 3 && parsedAuthors.length <= 20) {
    authorPart = `${parsedAuthors.slice(0, -1).join(', ')}, & ${parsedAuthors[parsedAuthors.length - 1]} `
  } else if (parsedAuthors.length > 20) {
    authorPart = `${parsedAuthors.slice(0, 19).join(', ')}, ... ${parsedAuthors[parsedAuthors.length - 1]} `
  }

  const yearPart = `(${norm.year || 'n.d.'}).`
  const titlePart = norm.title.endsWith('.') || norm.title.endsWith('?') || norm.title.endsWith('!')
    ? norm.title
    : `${norm.title}.`

  let sourcePart = ''
  if (norm.entryType === 'inproceedings' || norm.entryType === 'incollection') {
    const conf = norm.booktitle || norm.venue
    if (conf) {
      sourcePart = `In ${conf}`
      if (norm.pages) sourcePart += ` (pp. ${norm.pages})`
      sourcePart += '.'
      if (norm.publisher) sourcePart += ` ${norm.publisher}.`
    }
  } else if (norm.journal || (norm.venue && !/^arxiv$/i.test(norm.venue))) {
    const j = norm.journal || norm.venue
    const chunks = [j]
    if (norm.volume && norm.number) chunks.push(`${norm.volume}(${norm.number})`)
    else if (norm.volume) chunks.push(norm.volume)
    if (norm.pages) chunks.push(norm.pages)
    sourcePart = chunks.join(', ') + '.'
  } else if (norm.arxivId) {
    sourcePart = `arXiv preprint arXiv:${norm.arxivId}.`
  } else if (norm.publisher) {
    sourcePart = `${norm.publisher}.`
  }

  let locator = ''
  if (norm.doi) locator = `https://doi.org/${norm.doi}`
  else if (norm.url) locator = norm.url
  else if (norm.arxivId) locator = `https://arxiv.org/abs/${norm.arxivId}`

  return [authorPart + yearPart, titlePart, sourcePart, locator].filter(Boolean).join(' ')
}

function formatIeeeAuthor(parsed) {
  if (!parsed) return ''
  if (parsed.isCjk || parsed.isCorporate || parsed.initials.length === 0) return parsed.full
  const inits = parsed.initials
    .map((init) => (init.includes('-') ? init.split('-').map((s) => `${s}.`).join('-') : `${init}.`))
    .join(' ')
  return `${inits} ${parsed.family}`
}

function formatIeee(norm) {
  const parsedAuthors = norm.authors.map(parseAuthorName).filter(Boolean).map(formatIeeeAuthor)
  let authorPart = ''
  if (parsedAuthors.length === 1) {
    authorPart = `${parsedAuthors[0]}, `
  } else if (parsedAuthors.length === 2) {
    authorPart = `${parsedAuthors[0]} and ${parsedAuthors[1]}, `
  } else if (parsedAuthors.length >= 3 && parsedAuthors.length <= 6) {
    authorPart = `${parsedAuthors.slice(0, -1).join(', ')}, and ${parsedAuthors[parsedAuthors.length - 1]}, `
  } else if (parsedAuthors.length > 6) {
    authorPart = `${parsedAuthors[0]} et al., `
  }

  const titleCore = norm.title.replace(/[.,]+$/, '')
  const titlePart = `"${titleCore},"`

  const details = []
  if (norm.entryType === 'inproceedings' || norm.entryType === 'incollection') {
    const conf = norm.booktitle || norm.venue
    if (conf) details.push(`in ${conf}`)
    if (norm.volume) details.push(`vol. ${norm.volume}`)
    if (norm.number) details.push(`no. ${norm.number}`)
    if (norm.year) details.push(norm.year)
    if (norm.pages) details.push(`pp. ${norm.pages}`)
  } else if (norm.journal || (norm.venue && !/^arxiv$/i.test(norm.venue))) {
    details.push(norm.journal || norm.venue)
    if (norm.volume) details.push(`vol. ${norm.volume}`)
    if (norm.number) details.push(`no. ${norm.number}`)
    if (norm.pages) details.push(`pp. ${norm.pages}`)
    if (norm.year) details.push(norm.year)
  } else if (norm.arxivId) {
    details.push(`arXiv preprint arXiv:${norm.arxivId}`)
    if (norm.year) details.push(norm.year)
  } else {
    if (norm.publisher) details.push(norm.publisher)
    if (norm.year) details.push(norm.year)
  }

  let body = `${authorPart}${titlePart}`
  if (details.length > 0) body += ` ${details.join(', ')}`
  if (!body.endsWith('.')) body += '.'

  if (norm.doi) {
    body += ` doi: ${norm.doi}.`
  } else if (norm.url) {
    body += ` [Online]. Available: ${norm.url}`
  }
  return body
}

function assertFormat(format) {
  const f = typeof format === 'string' ? format.trim().toLowerCase() : ''
  if (!CITATION_FORMATS.includes(f)) {
    throw new Error(`不支持的引用格式：${String(format || '')}（仅支持 ${CITATION_FORMATS.join('、')}）`)
  }
  return f
}

/**
 * 将论文元数据格式化为指定引用格式（bibtex / ris / gbt7714 / apa / ieee）。
 */
export function formatCitation(meta, format) {
  const fmt = assertFormat(format)
  const norm = normalizeMetaForFormat(meta)
  switch (fmt) {
    case 'bibtex':
      return formatBibtex(norm)
    case 'ris':
      return formatRis(norm)
    case 'gbt7714':
      return formatGbt7714(norm)
    case 'apa':
      return formatApa(norm)
    case 'ieee':
      return formatIeee(norm)
  }
}

/**
 * 导出文献库中指定 ids 或全库论文的引用文本。
 */
export async function exportCitations(storeMod, { ids, format } = {}) {
  if (!storeMod || typeof storeMod.listPapers !== 'function' || typeof storeMod.getMeta !== 'function') {
    throw new Error('storeMod 必须提供 listPapers 与 getMeta 方法')
  }
  const fmt = assertFormat(format)

  let papers = []
  if (ids !== undefined && ids !== null) {
    if (!Array.isArray(ids)) throw new Error('ids 必须是论文 ID 数组')
    for (const id of ids) {
      papers.push(await storeMod.getMeta(id))
    }
  } else {
    papers = await storeMod.listPapers()
  }

  const usedKeys = new Set()
  const rendered = papers.map((meta) => {
    if (fmt !== 'bibtex') return formatCitation(meta, fmt)
    const norm = normalizeMetaForFormat(meta)
    const baseKey = makeCiteKey(norm)
    let key = baseKey
    let suffixIdx = 0
    while (usedKeys.has(key)) {
      suffixIdx += 1
      key = `${baseKey}_${suffixIdx}`
    }
    usedKeys.add(key)
    return formatBibtex(norm, key)
  })

  const sep = fmt === 'bibtex' || fmt === 'ris' ? '\n\n' : '\n'
  return {
    format: fmt,
    text: rendered.join(sep),
    count: papers.length,
  }
}

/* ------------------------------------------------------------------ Zotero 只读导入 */

async function loadSqliteDatabase() {
  if (process.env.PB_CITATIONS_DISABLE_SQLITE === '1') {
    throw new Error('读取 Zotero SQLite 数据库需要 Node.js >= 22.5（当前环境不支持 node:sqlite）；请升级 Node.js，BibTeX 与 RIS 导入导出仍可正常使用。')
  }
  try {
    const mod = await import('node:sqlite')
    if (mod && typeof mod.DatabaseSync === 'function') return mod.DatabaseSync
  } catch {
    /* 降级抛出清晰中文提示 */
  }
  throw new Error('读取 Zotero SQLite 数据库需要 Node.js >= 22.5（当前环境不支持 node:sqlite）；请升级 Node.js，BibTeX 与 RIS 导入导出仍可正常使用。')
}

async function validateZoteroSqlitePath(sqlitePath) {
  if (typeof sqlitePath !== 'string' || sqlitePath.trim() === '') {
    throw new Error('Zotero 数据库路径不能为空')
  }
  if (sqlitePath.includes('\0')) {
    throw new Error('Zotero 数据库路径包含非法空字节')
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(sqlitePath)) {
    throw new Error('Zotero 数据库路径不允许包含 ".." 路径穿越段')
  }
  const resolved = path.resolve(sqlitePath.trim())
  if (path.extname(resolved).toLowerCase() !== '.sqlite') {
    throw new Error('Zotero 数据库文件扩展名必须为 .sqlite')
  }
  let stat
  try {
    stat = await fsp.lstat(resolved)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new Error('找不到 Zotero 数据库文件')
    }
    throw new Error('无法访问 Zotero 数据库文件：' + (error && error.message ? error.message : String(error)), { cause: error })
  }
  if (!stat.isFile()) {
    throw new Error('Zotero 数据库路径必须是普通文件（不支持目录或符号链接）')
  }
  if (stat.size === 0) {
    throw new Error('Zotero 数据库文件为空')
  }
  return resolved
}

function isPathInsideDir(targetPath, baseDir) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath))
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

async function resolveZoteroAttachmentPath(rawPath, attachmentKey, storageBase) {
  const s = String(rawPath || '').trim()
  if (!s) return ''

  if (s.startsWith('storage:')) {
    const relRaw = s.slice('storage:'.length).replace(/^[\\/]+/, '')
    if (!relRaw || relRaw.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(relRaw)) return ''

    const candidates = []
    if (relRaw.includes('/') || relRaw.includes('\\')) {
      candidates.push(path.resolve(storageBase, relRaw))
    }
    if (attachmentKey) {
      candidates.push(path.resolve(storageBase, attachmentKey, relRaw))
    }
    candidates.push(path.resolve(storageBase, relRaw))

    const safeCandidates = candidates.filter((cand) => isPathInsideDir(cand, storageBase))
    for (const cand of safeCandidates) {
      try {
        const st = await fsp.stat(cand)
        if (st.isFile()) return cand
      } catch {
        /* 尝试下一个候选 */
      }
    }
    return safeCandidates[0] || ''
  }

  if (/^https?:\/\//i.test(s)) return ''
  if (s.startsWith('file://')) {
    try {
      const local = fileURLToPath(s)
      return /\.pdf$/i.test(local) ? local : ''
    } catch {
      return ''
    }
  }
  if (path.isAbsolute(s) && /\.pdf$/i.test(s)) return path.resolve(s)
  return ''
}

/**
 * 只读读取 Zotero zotero.sqlite 文献库。
 * 严禁直接打开原文件：先校验路径，再将 zotero.sqlite 及同级 -wal/-shm 复制到 os.tmpdir() 独立临时目录，
 * 以 { readOnly: true } 打开临时副本，finally 阶段必定清理临时目录。
 */
export async function readZoteroLibrary(sqlitePath, { storageDir, collections, limit } = {}) {
  const resolvedDb = await validateZoteroSqlitePath(sqlitePath)
  const DatabaseSync = await loadSqliteDatabase()
  const effectiveStorageDir = storageDir ? path.resolve(String(storageDir)) : path.join(path.dirname(resolvedDb), 'storage')

  const copyDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-zotero-copy-'))
  const copyPath = path.join(copyDir, 'zotero.sqlite')
  let db = null

  try {
    try {
      await fsp.copyFile(resolvedDb, copyPath)
    } catch (error) {
      throw new Error('复制 Zotero 数据库临时副本失败：' + (error && error.message ? error.message : String(error)), { cause: error })
    }

    for (const suffix of ['-wal', '-shm']) {
      const srcSide = resolvedDb + suffix
      const sideStat = await fsp.lstat(srcSide).catch(() => null)
      if (sideStat && sideStat.isFile()) {
        try {
          await fsp.copyFile(srcSide, copyPath + suffix)
        } catch (error) {
          // Windows 下运行中的 Zotero 会对 -shm 持有共享内存字节锁（EBUSY），跳过 -shm 仍可读取已提交 WAL 数据
          if (suffix === '-shm' && error && (error.code === 'EBUSY' || error.code === 'EACCES')) continue
          throw new Error(`复制 Zotero 附属文件 (${suffix}) 失败：` + (error && error.message ? error.message : String(error)), { cause: error })
        }
      }
    }

    db = new DatabaseSync(copyPath, { readOnly: true })

    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all().map((row) => String(row.name)),
    )
    for (const req of ['items', 'itemTypes', 'fields', 'itemData', 'itemDataValues', 'creators', 'itemCreators']) {
      if (!tables.has(req)) {
        throw new Error(`该 SQLite 文件不是有效的 Zotero 数据库（缺少核心表 ${req}）`)
      }
    }

    const warnings = []
    const hasDeleted = tables.has('deletedItems')
    const hasCollections = tables.has('collections') && tables.has('collectionItems')
    const hasAttachments = tables.has('itemAttachments')
    const hasCreatorTypes = tables.has('creatorTypes')
    const hasTags = tables.has('tags') && tables.has('itemTags')

    const creatorCols = new Set(db.prepare('PRAGMA table_info(creators)').all().map((r) => String(r.name)))
    const hasFieldMode = creatorCols.has('fieldMode')

    const collectionList = []
    const collectionsById = new Map()
    const itemCollections = new Map()
    if (hasCollections) {
      const colRows = db.prepare(`
        SELECT c.collectionID, c.collectionName, c.parentCollectionID, c.key,
               COUNT(ci.itemID) AS itemCount
        FROM collections c
        LEFT JOIN collectionItems ci ON ci.collectionID = c.collectionID
        GROUP BY c.collectionID
        ORDER BY c.collectionName COLLATE NOCASE
      `).all()
      for (const row of colRows) {
        const info = {
          id: Number(row.collectionID),
          key: String(row.key || ''),
          name: String(row.collectionName || ''),
          parentId: row.parentCollectionID !== null && row.parentCollectionID !== undefined ? Number(row.parentCollectionID) : null,
          itemCount: Number(row.itemCount || 0),
        }
        collectionList.push(info)
        collectionsById.set(info.id, info)
      }
      for (const ci of db.prepare('SELECT collectionID, itemID FROM collectionItems').all()) {
        const col = collectionsById.get(Number(ci.collectionID))
        if (!col) continue
        const itemId = Number(ci.itemID)
        if (!itemCollections.has(itemId)) itemCollections.set(itemId, [])
        itemCollections.get(itemId).push(col)
      }
    }

    // 过滤目标集合（按名称、key 或 ID 匹配）
    let allowedCollectionIds = null
    if (collections !== undefined && collections !== null) {
      const wanted = (Array.isArray(collections) ? collections : [collections])
        .map((c) => String(c || '').trim())
        .filter(Boolean)
      if (wanted.length > 0) {
        allowedCollectionIds = new Set()
        const wantedLower = new Set(wanted.map((w) => w.toLowerCase()))
        for (const col of collectionList) {
          if (
            wantedLower.has(col.name.toLowerCase()) ||
            (col.key && wantedLower.has(col.key.toLowerCase())) ||
            wantedLower.has(String(col.id))
          ) {
            allowedCollectionIds.add(col.id)
          }
        }
      }
    }

    const deletedClause = hasDeleted ? 'AND i.itemID NOT IN (SELECT itemID FROM deletedItems)' : ''
    const itemRows = db.prepare(`
      SELECT i.itemID, i.key, it.typeName
      FROM items i
      JOIN itemTypes it ON it.itemTypeID = i.itemTypeID
      WHERE it.typeName NOT IN ('attachment', 'note', 'annotation')
      ${deletedClause}
      ORDER BY i.itemID ASC
    `).all()

    const fieldMap = new Map()
    for (const row of db.prepare(`
      SELECT idata.itemID, f.fieldName, val.value
      FROM itemData idata
      JOIN fields f ON f.fieldID = idata.fieldID
      JOIN itemDataValues val ON val.valueID = idata.valueID
    `).all()) {
      const itemId = Number(row.itemID)
      if (!fieldMap.has(itemId)) fieldMap.set(itemId, {})
      fieldMap.get(itemId)[String(row.fieldName)] = row.value === null || row.value === undefined ? '' : String(row.value)
    }

    const creatorMap = new Map()
    const creatorSql = `
      SELECT ic.itemID, c.firstName, c.lastName,
             ${hasFieldMode ? 'c.fieldMode' : '0 AS fieldMode'},
             ${hasCreatorTypes ? 'ct.creatorType' : "'author' AS creatorType"}
      FROM itemCreators ic
      JOIN creators c ON c.creatorID = ic.creatorID
      ${hasCreatorTypes ? 'LEFT JOIN creatorTypes ct ON ct.creatorTypeID = ic.creatorTypeID' : ''}
      ORDER BY ic.itemID ASC, ic.orderIndex ASC
    `
    for (const row of db.prepare(creatorSql).all()) {
      const itemId = Number(row.itemID)
      if (!creatorMap.has(itemId)) creatorMap.set(itemId, { authors: [], editors: [] })
      const first = collapseSpaces(row.firstName || '')
      const last = collapseSpaces(row.lastName || '')
      const full = Number(row.fieldMode) === 1 || !first ? last || first : `${first} ${last}`
      if (!full) continue
      const bucket = creatorMap.get(itemId)
      const cType = String(row.creatorType || 'author')
      if (cType === 'author' || cType === 'presenter') bucket.authors.push(full)
      else bucket.editors.push(full)
    }

    const tagMap = new Map()
    if (hasTags) {
      for (const row of db.prepare(`
        SELECT it.itemID, t.name
        FROM itemTags it
        JOIN tags t ON t.tagID = it.tagID
      `).all()) {
        const itemId = Number(row.itemID)
        if (!tagMap.has(itemId)) tagMap.set(itemId, [])
        const name = collapseSpaces(row.name || '')
        if (name) tagMap.get(itemId).push(name)
      }
    }

    const attachmentMap = new Map()
    if (hasAttachments) {
      const attDeleted = hasDeleted ? 'AND ia.itemID NOT IN (SELECT itemID FROM deletedItems)' : ''
      for (const row of db.prepare(`
        SELECT ia.parentItemID, ia.contentType, ia.path, att.key AS attachmentKey
        FROM itemAttachments ia
        JOIN items att ON att.itemID = ia.itemID
        WHERE ia.parentItemID IS NOT NULL
        ${attDeleted}
      `).all()) {
        const pid = Number(row.parentItemID)
        const ctype = String(row.contentType || '').toLowerCase()
        const attPath = String(row.path || '')
        if (ctype !== 'application/pdf' && !/\.pdf$/i.test(attPath)) continue
        if (!attachmentMap.has(pid)) attachmentMap.set(pid, [])
        attachmentMap.get(pid).push({ path: attPath, key: String(row.attachmentKey || '') })
      }
    }

    const maxItems = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : Infinity
    const entries = []

    for (const item of itemRows) {
      if (entries.length >= maxItems) break
      const itemId = Number(item.itemID)
      const cols = itemCollections.get(itemId) || []
      if (allowedCollectionIds !== null && !cols.some((c) => allowedCollectionIds.has(c.id))) {
        continue
      }

      const fields = fieldMap.get(itemId) || {}
      const creators = creatorMap.get(itemId) || { authors: [], editors: [] }
      const authors = creators.authors.length > 0 ? creators.authors : creators.editors
      const title = collapseSpaces(fields.title || '')
      const extra = String(fields.extra || '')
      const doi = normalizeDoi(collapseSpaces(fields.DOI || '')) || normalizeDoi(extractFieldFromExtra(extra, 'DOI')) || ''
      const arxivId =
        extractArxivFromText(fields.url || '') ||
        extractArxivFromText(extra) ||
        extractArxivFromText(fields.archiveLocation || '') ||
        extractArxivFromText(fields.publicationTitle || '') ||
        ''

      const attachments = attachmentMap.get(itemId) || []
      let pdfPath = ''
      for (const att of attachments) {
        const resolvedPdf = await resolveZoteroAttachmentPath(att.path, att.key, effectiveStorageDir)
        if (resolvedPdf) {
          pdfPath = resolvedPdf
          break
        }
      }

      const typeName = String(item.typeName || 'document')
      const entryType = ZOTERO_TYPE_MAP[typeName] || 'misc'
      const journal = collapseSpaces(fields.publicationTitle || '')
      const booktitle = collapseSpaces(fields.proceedingsTitle || fields.conferenceName || fields.bookTitle || '')
      const publisher = collapseSpaces(fields.publisher || fields.university || fields.institution || '')

      const entry = buildNormalizedEntry({
        citekey: '',
        entryType,
        title,
        authors,
        year: fields.date || '',
        venue: journal || booktitle || publisher,
        journal,
        booktitle,
        publisher,
        volume: fields.volume || '',
        number: fields.issue || '',
        pages: fields.pages || '',
        doi,
        arxivId,
        url: fields.url || '',
        abstract: fields.abstractNote || '',
        keywords: tagMap.get(itemId) || [],
        pdfPath,
        collection: cols.map((c) => c.name),
        rawType: typeName,
      })

      if (!entry.title && entry.authors.length === 0 && !entry.doi && !entry.arxivId && !entry.pdfPath) {
        warnings.push(`Zotero 条目 #${itemId} 缺少标题与标识符，已跳过`)
        continue
      }
      entries.push(entry)
    }

    return {
      entries,
      collections: collectionList,
      warnings,
    }
  } finally {
    if (db) {
      try { db.close() } catch { /* ignore close errors */ }
    }
    await fsp.rm(copyDir, { recursive: true, force: true }).catch(() => {})
  }
}

function extractFieldFromExtra(extra, label) {
  if (!extra) return ''
  const re = new RegExp(`^\\s*${label}\\s*:\\s*(.+)$`, 'im')
  const match = re.exec(extra)
  return match ? match[1].trim() : ''
}

/* ------------------------------------------------------------------ 批量入库与去重 */

function fileSha1(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha1')
    const stream = createReadStream(file)
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

const PDF_HEADER_MAGIC = Buffer.from('%PDF-', 'latin1')

async function validateLocalPdfPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, reason: '本地 PDF 路径为空' }
  }
  const trimmed = rawPath.trim()
  if (trimmed.includes('\0')) {
    return { ok: false, reason: '本地 PDF 路径包含非法空字节' }
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) {
    return { ok: false, reason: '本地 PDF 路径不允许包含 ".." 路径穿越段' }
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, reason: '本地 PDF 路径必须是绝对路径' }
  }
  const resolved = path.resolve(trimmed)
  if (path.extname(resolved).toLowerCase() !== '.pdf') {
    return { ok: false, reason: '本地附件扩展名必须为 .pdf' }
  }
  const st = await fsp.lstat(resolved).catch(() => null)
  if (!st) {
    return { ok: false, reason: '找不到本地 PDF 文件' }
  }
  if (!st.isFile()) {
    return { ok: false, reason: '本地 PDF 必须是普通文件（不支持目录或符号链接）' }
  }
  if (st.size < PDF_HEADER_MAGIC.length) {
    return { ok: false, reason: '本地 PDF 文件内容无效（长度不足）' }
  }
  let fh = null
  try {
    fh = await fsp.open(resolved, 'r')
    const header = Buffer.alloc(PDF_HEADER_MAGIC.length)
    const { bytesRead } = await fh.read(header, 0, PDF_HEADER_MAGIC.length, 0)
    if (bytesRead < PDF_HEADER_MAGIC.length || !header.equals(PDF_HEADER_MAGIC)) {
      return { ok: false, reason: '文件内容不是有效的 PDF（缺少 %PDF- 文件头）' }
    }
  } catch {
    return { ok: false, reason: '无法读取本地 PDF 文件头' }
  } finally {
    if (fh) await fh.close().catch(() => {})
  }
  return { ok: true, path: resolved }
}

function findExistingPaper(storeMod, papers, candidate) {
  if (storeMod && typeof storeMod.matchExistingPaper === 'function') {
    return storeMod.matchExistingPaper(papers, candidate, { matchTitleYear: true })
  }
  const targetPath = candidate.srcPath ? path.resolve(candidate.srcPath).toLowerCase() : ''
  const normTitle = collapseSpaces(candidate.title || '').toLowerCase()
  const normYear = String(candidate.year || '').trim()
  return papers.find((item) => {
    if (targetPath && item.srcPath && path.resolve(item.srcPath).toLowerCase() === targetPath) return true
    if (targetPath && item.originPath && path.resolve(item.originPath).toLowerCase() === targetPath) return true
    if (candidate.contentHash && item.contentHash && item.contentHash === candidate.contentHash) return true
    if (candidate.arxivId && item.arxivId && String(item.arxivId) === String(candidate.arxivId)) return true
    if (candidate.doi && item.doi && String(item.doi).toLowerCase() === String(candidate.doi).toLowerCase()) return true
    return (
      !targetPath &&
      !candidate.doi &&
      !candidate.arxivId &&
      Boolean(normTitle) &&
      collapseSpaces(item.title || '').toLowerCase() === normTitle &&
      (!normYear || !item.year || String(item.year) === normYear)
    )
  })
}

async function importNormalizedEntries(
  storeMod,
  entries,
  { topic, dryRun = false, allowMetadataOnly = false, warnings = [], importPaper } = {},
) {
  if (!storeMod || typeof storeMod.listPapers !== 'function' || typeof storeMod.addPaper !== 'function') {
    throw new Error('storeMod 必须提供 listPapers 与 addPaper 方法')
  }

  const outWarnings = [...warnings]
  const existingPapers = (await storeMod.listPapers()).slice()
  const cleanTopic = typeof topic === 'string' && topic.trim() ? topic.trim() : ''
  const items = []
  let imported = 0
  let duplicates = 0
  let skipped = 0

  for (const entry of entries) {
    let resolvedPdf = ''
    let contentHash = ''
    let hasLocalPdf = false

    if (entry.pdfPath) {
      const checked = await validateLocalPdfPath(entry.pdfPath)
      if (checked.ok) {
        resolvedPdf = checked.path
        hasLocalPdf = true
        try {
          contentHash = await fileSha1(resolvedPdf)
        } catch {
          contentHash = ''
        }
      } else {
        outWarnings.push(`${checked.reason}：${entry.pdfPath}（${entry.title || entry.citekey || '未命名条目'}）`)
      }
    }

    if (!hasLocalPdf && !allowMetadataOnly) {
      skipped += 1
      items.push({
        title: entry.title || '未命名论文',
        citekey: entry.citekey || '',
        status: 'skipped',
        reason: entry.pdfPath ? 'missing_pdf' : 'no_pdf',
      })
      continue
    }

    const metaInput = {
      title: entry.title || (resolvedPdf ? path.basename(resolvedPdf, path.extname(resolvedPdf)) : '未命名论文'),
      authors: entry.authors || [],
      year: entry.year || '',
      venue: entry.venue || '',
      entryType: entry.entryType,
      journal: entry.journal,
      booktitle: entry.booktitle,
      publisher: entry.publisher,
      volume: entry.volume,
      number: entry.number,
      pages: entry.pages,
      arxivId: entry.arxivId || '',
      doi: entry.doi || '',
      abstract: entry.abstract || '',
      url: entry.url || '',
      topics: cleanTopic ? [cleanTopic] : [],
      tags: entry.keywords || [],
      storage: 'link',
      srcPath: resolvedPdf,
      originPath: resolvedPdf,
      hasText: hasLocalPdf,
      contentHash,
    }

    if (dryRun) {
      const dup = findExistingPaper(storeMod, existingPapers, metaInput)
      if (dup) {
        duplicates += 1
        items.push({
          title: metaInput.title,
          citekey: entry.citekey || '',
          status: 'duplicate',
          paperId: dup.id,
          dryRun: true,
        })
      } else {
        imported += 1
        existingPapers.push({ id: '(dry-run)', ...metaInput })
        items.push({
          title: metaInput.title,
          citekey: entry.citekey || '',
          status: 'imported',
          reason: hasLocalPdf ? 'pdf' : 'metadata_only',
          dryRun: true,
          meta: metaInput,
        })
      }
      continue
    }

    // 元数据记录（无 DOI/arXivId/路径）在入库前再做一次标题防重，其余交给 storeMod.addPaper 临界区去重
    if (!metaInput.srcPath && !metaInput.doi && !metaInput.arxivId) {
      const dup = findExistingPaper(storeMod, existingPapers, metaInput)
      if (dup) {
        duplicates += 1
        items.push({
          title: metaInput.title,
          citekey: entry.citekey || '',
          status: 'duplicate',
          paperId: dup.id,
        })
        continue
      }
    }

    const added =
      hasLocalPdf && typeof importPaper === 'function'
        ? await importPaper({ ...metaInput, storage: undefined, copyFrom: resolvedPdf })
        : await storeMod.addPaper(metaInput)
    if (added.existed) {
      duplicates += 1
      items.push({
        title: added.meta.title,
        citekey: entry.citekey || '',
        status: 'duplicate',
        paperId: added.meta.id,
      })
    } else {
      imported += 1
      existingPapers.push(added.meta)
      items.push({
        title: added.meta.title,
        citekey: entry.citekey || '',
        status: 'imported',
        paperId: added.meta.id,
        reason: hasLocalPdf ? 'pdf' : 'metadata_only',
        meta: added.meta,
      })
    }
  }

  return {
    imported,
    duplicates,
    skipped,
    warnings: outWarnings,
    items,
  }
}

/**
 * 从 BibTeX / RIS 文本批量导入论文到 storeMod（复用已有 DOI / arXivId / 路径 / 内容指纹去重）。
 */
export async function importBibEntries(
  storeMod,
  { text, format = 'bibtex', topic, dryRun = false, allowMetadataOnly = false, importPaper } = {},
) {
  if (typeof text !== 'string') throw new Error('导入文本必须是字符串')
  const fmt = typeof format === 'string' ? format.trim().toLowerCase() : ''
  if (!IMPORT_FORMATS.includes(fmt)) {
    throw new Error(`不支持的导入格式：${String(format || '')}（仅支持 bibtex、ris）`)
  }
  const parsed = fmt === 'ris' ? parseRis(text) : parseBibtex(text)
  return importNormalizedEntries(storeMod, parsed.entries, {
    topic,
    dryRun,
    allowMetadataOnly,
    warnings: parsed.warnings,
    importPaper,
  })
}

/**
 * 从 Zotero SQLite 文献库只读读取并批量导入到 storeMod。
 */
export async function importZoteroLibrary(
  storeMod,
  { dbPath, storageDir, collection, topic, dryRun = false, allowMetadataOnly = false, importPaper } = {},
) {
  const zotero = await readZoteroLibrary(dbPath, {
    storageDir,
    collections: collection !== undefined && collection !== null ? collection : undefined,
  })
  const effectiveTopic = typeof topic === 'string' && topic.trim()
    ? topic.trim()
    : (typeof collection === 'string' && collection.trim() ? collection.trim() : undefined)
  const res = await importNormalizedEntries(storeMod, zotero.entries, {
    topic: effectiveTopic,
    dryRun,
    allowMetadataOnly,
    warnings: zotero.warnings,
    importPaper,
  })
  return {
    imported: res.imported,
    duplicates: res.duplicates,
    missingPdf: res.skipped,
    warnings: res.warnings,
    items: res.items,
  }
}
