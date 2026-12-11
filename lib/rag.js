/**
 * 跨论文混合全文检索（SQLite FTS5 + 纯 JS Okapi BM25 双引擎，零外部依赖）。
 *
 * 设计要点：
 *   - 双引擎返回完全一致的结果契约：{ query, engine, total, hits: [{ paperId, title, sectionId, page, blockId, snippet, score, source, citationRef }] }；
 *   - 中英文混合分词（CJK 二元组 bigram + 拉丁/数字小写词元），确保中英文查询在 FTS5 与 BM25 下均能准确召回与排序；
 *   - 索引覆盖三类数据源：论文结构化段落（doc）、已保存译文（trans）、研读笔记与批注（notes）；
 *   - 自动探测本地 SQLite FTS5 可用性：当宿主 Node 支持 node:sqlite 且处于本地 SQLite 模式时默认使用 fts5，
 *     否则（如 Node < 22.5、JSON 降级或外置 PG/MySQL 模式）自动无错退化为 JSON BM25。
 */
import { existsSync, promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import * as defaultStore from './store.js'
import { paperCitation } from './paper-context.js'

const VALID_SCOPES = new Set(['all', 'doc', 'trans', 'notes'])
const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100
const BM25_K1 = 1.5
const BM25_B = 0.75

const CJK_OR_LATIN_RE = /([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+)|([a-z0-9]+)/g

const SHARED = (globalThis.__pbRagShared ||= {
  sqliteChecked: false,
  sqliteAvailable: false,
  DatabaseSync: null,
  ftsDb: null,
  ftsPath: '',
  activeFtsOps: 0,
  syncChain: Promise.resolve(),
})

function withSyncQueue(task) {
  const run = SHARED.syncChain.then(task, task)
  SHARED.syncChain = run.then(() => undefined, () => undefined)
  return run
}

function resolveDataRoot(deps = {}) {
  if (typeof deps.dataDir === 'string' && deps.dataDir.trim() !== '') {
    return path.resolve(deps.dataDir.trim())
  }
  const injectedStore = deps.store
  if (injectedStore && typeof injectedStore.DATA_DIR === 'string' && injectedStore.DATA_DIR.trim() !== '') {
    return path.resolve(injectedStore.DATA_DIR.trim())
  }
  if (injectedStore && typeof injectedStore.DATA_ROOT === 'string' && injectedStore.DATA_ROOT.trim() !== '') {
    return path.resolve(injectedStore.DATA_ROOT.trim())
  }
  const fromEnv = process.env.DSH_PAPER_WORKBENCH_DATA
  if (fromEnv && String(fromEnv).trim() !== '') {
    return path.resolve(String(fromEnv).trim())
  }
  if (typeof defaultStore.DATA_DIR === 'string' && defaultStore.DATA_DIR.trim() !== '') {
    return path.resolve(defaultStore.DATA_DIR.trim())
  }
  if (typeof defaultStore.DATA_ROOT === 'string' && defaultStore.DATA_ROOT.trim() !== '') {
    return path.resolve(defaultStore.DATA_ROOT.trim())
  }
  return path.join(os.homedir(), '.dsh', 'paper-workbench')
}

function ftsDbPath(dataRoot) {
  return path.join(dataRoot, 'rag-fts.db')
}

function bm25IndexPath(dataRoot) {
  return path.join(dataRoot, 'rag-bm25.json')
}

/**
 * 中英文混合分词：
 *   - 连续拉丁字母/数字切分为小写词元（例：FlashAttention-2 -> ['flashattention', '2']）；
 *   - 连续 CJK 字符按二元组（bigram）切分；单字 CJK 保留单字词元。
 */
export function tokenizeText(text) {
  const normalized = String(text || '').normalize('NFKC').toLowerCase()
  if (!normalized) return []
  const tokens = []
  CJK_OR_LATIN_RE.lastIndex = 0
  let match
  while ((match = CJK_OR_LATIN_RE.exec(normalized)) !== null) {
    if (match[1]) {
      const cjk = match[1]
      if (cjk.length === 1) {
        tokens.push(cjk)
      } else {
        for (let i = 0; i < cjk.length - 1; i += 1) {
          tokens.push(cjk.slice(i, i + 2))
        }
      }
    } else if (match[2]) {
      tokens.push(match[2])
    }
  }
  return tokens
}

function normalizeTopics(raw) {
  if (raw === null || raw === undefined) return []
  const arr = Array.isArray(raw) ? raw : [raw]
  const seen = new Set()
  const out = []
  for (const item of arr) {
    const clean = String(item || '').trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out
}

function topicsIntersect(paperTopics, filterTopics) {
  if (!filterTopics || filterTopics.length === 0) return true
  const paperSet = new Set((paperTopics || []).map((t) => String(t || '').trim().toLowerCase()).filter(Boolean))
  for (const ft of filterTopics) {
    if (paperSet.has(ft.toLowerCase())) return true
  }
  return false
}

function formatCitationRef(paperId, page, sectionId) {
  const safePage = Number.isInteger(page) && page > 0 ? page : 1
  const secPart = sectionId && String(sectionId).trim() ? ' / ' + String(sectionId).trim() : ''
  return `[${paperId} / p.${safePage}${secPart}]`
}

function buildSnippet(rawText, queryTokens, maxLen = 220) {
  const clean = String(rawText || '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  if (clean.length <= maxLen) return clean

  const lower = clean.toLowerCase()
  const sortedTokens = [...new Set(queryTokens || [])].sort((a, b) => b.length - a.length)
  let hitIdx = -1
  for (const tok of sortedTokens) {
    if (!tok) continue
    const idx = lower.indexOf(tok)
    if (idx !== -1) {
      hitIdx = idx
      break
    }
  }

  if (hitIdx === -1) {
    return clean.slice(0, maxLen - 1).trimEnd() + '…'
  }

  const start = Math.max(0, hitIdx - 60)
  const end = Math.min(clean.length, start + maxLen)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < clean.length ? '…' : ''
  return prefix + clean.slice(start, end).trim() + suffix
}

/* ------------------------------------------------------------------ SQLite FTS5 检测与连接 */

async function probeSqliteFts5() {
  if (SHARED.sqliteChecked) return SHARED.sqliteAvailable
  SHARED.sqliteChecked = true
  try {
    const mod = await import('node:sqlite')
    if (!mod || typeof mod.DatabaseSync !== 'function') {
      SHARED.sqliteAvailable = false
      return false
    }
    const probe = new mod.DatabaseSync(':memory:')
    try {
      probe.exec('CREATE VIRTUAL TABLE _fts5_probe USING fts5(x)')
    } finally {
      probe.close()
    }
    SHARED.DatabaseSync = mod.DatabaseSync
    SHARED.sqliteAvailable = true
    return true
  } catch {
    SHARED.DatabaseSync = null
    SHARED.sqliteAvailable = false
    return false
  }
}

export function closeRagIndex({ force = false } = {}) {
  if (!SHARED.ftsDb) return false
  if (!force && (SHARED.activeFtsOps || 0) > 0) return false
  const db = SHARED.ftsDb
  SHARED.ftsDb = null
  SHARED.ftsPath = ''
  try {
    db.close()
  } catch {
    // 忽略关闭错误，避免测试清理卡死
  }
  return true
}

function withFtsDb(filePath, fn) {
  const db = openFtsDb(filePath)
  SHARED.activeFtsOps = (SHARED.activeFtsOps || 0) + 1
  try {
    return fn(db)
  } finally {
    SHARED.activeFtsOps = Math.max(0, (SHARED.activeFtsOps || 1) - 1)
    if (SHARED.activeFtsOps === 0) closeRagIndex()
  }
}

function openFtsDb(filePath) {
  if (SHARED.ftsDb && SHARED.ftsPath === filePath) return SHARED.ftsDb
  closeRagIndex()
  const DatabaseSync = SHARED.DatabaseSync
  if (!DatabaseSync) throw new Error('SQLite FTS5 不可用')
  const db = new DatabaseSync(filePath)
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(`
      CREATE TABLE IF NOT EXISTS rag_papers (
        paper_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        topics TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS rag_chunks USING fts5(
        chunk_id UNINDEXED,
        paper_id UNINDEXED,
        source UNINDEXED,
        section_id UNINDEXED,
        page UNINDEXED,
        block_id UNINDEXED,
        raw_title UNINDEXED,
        raw_text UNINDEXED,
        title_tokens,
        tokens
      );
    `)
  } catch (error) {
    try { db.close() } catch {}
    throw error
  }
  SHARED.ftsDb = db
  SHARED.ftsPath = filePath
  return db
}

async function isExternalDatabaseMode(storeMod) {
  if (String(process.env.PB_DB_ENGINE || '').trim().toLowerCase() === 'json') {
    return true
  }
  if (!storeMod || typeof storeMod.getConfig !== 'function') return false
  try {
    const cfg = await storeMod.getConfig()
    const driver = String(cfg?.database?.driver || 'sqlite').trim().toLowerCase()
    return driver === 'postgres' || driver === 'postgresql' || driver === 'pg' || driver === 'mysql' || driver === 'mariadb'
  } catch {
    return false
  }
}

async function resolveEngine(requestedEngine, storeMod) {
  const req = String(requestedEngine || 'auto').trim().toLowerCase()
  const hasFts = await probeSqliteFts5()
  if (req === 'bm25') return 'bm25'
  if (req === 'fts5') {
    if (!hasFts) {
      throw new Error('当前 Node 环境不支持 SQLite FTS5，请改用 bm25 引擎')
    }
    return 'fts5'
  }
  if (req !== '' && req !== 'auto') {
    throw new Error('不支持的检索引擎：' + requestedEngine + '（仅支持 auto / fts5 / bm25）')
  }
  if (!hasFts) return 'bm25'
  if (await isExternalDatabaseMode(storeMod)) return 'bm25'
  return 'fts5'
}

/* ------------------------------------------------------------------ 论文语料抽取 */

function transEntryText(val) {
  if (typeof val === 'string') return val.trim()
  if (val && typeof val === 'object') {
    if (typeof val.zh === 'string') return val.zh.trim()
    if (typeof val.text === 'string') return val.text.trim()
  }
  return ''
}

async function collectPaperRecord(paperId, deps = {}) {
  const storeMod = deps.store || defaultStore
  let meta = null
  try {
    meta = await storeMod.getMeta(paperId)
  } catch {
    meta = null
  }
  if (!meta) return null

  const title = String(meta.title || paperId).trim()
  const topics = normalizeTopics(meta.topics)
  const titleTokens = tokenizeText(title)

  const [doc, trans, studyNotes, annotations, legacyNotes] = await Promise.all([
    typeof storeMod.readDoc === 'function' ? storeMod.readDoc(paperId).catch(() => null) : null,
    typeof storeMod.readTrans === 'function' ? storeMod.readTrans(paperId).catch(() => null) : null,
    typeof storeMod.readStudyNotes === 'function' ? storeMod.readStudyNotes(paperId).catch(() => []) : [],
    typeof storeMod.readAnnotations === 'function' ? storeMod.readAnnotations(paperId).catch(() => []) : [],
    typeof storeMod.readNotes === 'function' ? storeMod.readNotes(paperId).catch(() => null) : null,
  ])

  const chunks = []
  const byHash = new Map()
  const secByHash = new Map()

  if (doc && Array.isArray(doc.sections)) {
    for (const sec of doc.sections) {
      if (!sec || typeof sec !== 'object') continue
      if (sec.hash) secByHash.set('t:' + String(sec.hash), sec)
    }
  }

  // 1) 文档正文段落（source: 'doc'）
  const paragraphs = doc && Array.isArray(doc.paragraphs) ? doc.paragraphs : []
  if (paragraphs.length > 0) {
    for (let i = 0; i < paragraphs.length; i += 1) {
      const p = paragraphs[i]
      if (!p || typeof p !== 'object') continue
      if (p.hash) byHash.set(String(p.hash), p)
      const rawText = [p.text, p.latex && p.latex !== p.text ? p.latex : ''].filter(Boolean).join('\n').trim()
      if (!rawText) continue
      const tokens = tokenizeText(rawText)
      if (tokens.length === 0) continue
      const page = Number.isInteger(p.page) && p.page > 0 ? p.page : 1
      const sectionId = p.section ? String(p.section) : null
      const blockId = p.blockId ? String(p.blockId) : null
      chunks.push({
        chunkId: `doc:${p.id || i}`,
        paperId,
        source: 'doc',
        sectionId,
        page,
        blockId,
        rawTitle: title,
        rawText,
        titleTokens,
        tokens,
      })
    }
  } else if (typeof meta.abstract === 'string' && meta.abstract.trim() !== '') {
    const tokens = tokenizeText(meta.abstract)
    if (tokens.length > 0) {
      chunks.push({
        chunkId: 'doc:abstract',
        paperId,
        source: 'doc',
        sectionId: 'abstract',
        page: 1,
        blockId: null,
        rawTitle: title,
        rawText: meta.abstract.trim(),
        titleTokens,
        tokens,
      })
    }
  }

  // 2) 已存储译文（source: 'trans'）
  const transEntries =
    trans && typeof trans === 'object'
      ? (trans.entries && typeof trans.entries === 'object' ? trans.entries : {})
      : {}
  for (const [key, val] of Object.entries(transEntries)) {
    const rawText = transEntryText(val)
    if (!rawText) continue
    const tokens = tokenizeText(rawText)
    if (tokens.length === 0) continue
    const para = byHash.get(key)
    const sec = secByHash.get(key)
    const page = para && Number.isInteger(para.page) && para.page > 0
      ? para.page
      : sec && Number.isInteger(sec.page) && sec.page > 0
        ? sec.page
        : 1
    const sectionId = para && para.section ? String(para.section) : sec && sec.id ? String(sec.id) : null
    const blockId = para && para.blockId ? String(para.blockId) : null
    chunks.push({
      chunkId: `trans:${key}`,
      paperId,
      source: 'trans',
      sectionId,
      page,
      blockId,
      rawTitle: title,
      rawText,
      titleTokens,
      tokens,
    })
  }

  // 3) 研读笔记与批注（source: 'notes'）
  if (Array.isArray(studyNotes)) {
    for (let i = 0; i < studyNotes.length; i += 1) {
      const note = studyNotes[i]
      if (!note || typeof note !== 'object') continue
      const rawText = [note.title, note.anchorQuote, note.markdown].filter((s) => typeof s === 'string' && s.trim()).join('\n').trim()
      if (!rawText) continue
      const tokens = tokenizeText(rawText)
      if (tokens.length === 0) continue
      chunks.push({
        chunkId: `note:${note.id || i}`,
        paperId,
        source: 'notes',
        sectionId: note.sectionId ? String(note.sectionId) : null,
        page: Number.isInteger(note.page) && note.page > 0 ? note.page : 1,
        blockId: note.blockId ? String(note.blockId) : null,
        rawTitle: title,
        rawText,
        titleTokens,
        tokens,
      })
    }
  }

  const mergedAnns = Array.isArray(annotations) && annotations.length > 0
    ? annotations
    : legacyNotes && Array.isArray(legacyNotes.highlights)
      ? legacyNotes.highlights
      : []
  for (let i = 0; i < mergedAnns.length; i += 1) {
    const ann = mergedAnns[i]
    if (!ann || typeof ann !== 'object') continue
    const rawText = [ann.note, ann.quote].filter((s) => typeof s === 'string' && s.trim()).join(' — ').trim()
    if (!rawText) continue
    const tokens = tokenizeText(rawText)
    if (tokens.length === 0) continue
    chunks.push({
      chunkId: `ann:${ann.id || i}`,
      paperId,
      source: 'notes',
      sectionId: ann.sectionId ? String(ann.sectionId) : null,
      page: Number.isInteger(ann.page) && ann.page > 0 ? ann.page : 1,
      blockId: ann.blockId ? String(ann.blockId) : null,
      rawTitle: title,
      rawText,
      titleTokens,
      tokens,
    })
  }

  return {
    paperId,
    title,
    topics,
    updatedAt: new Date().toISOString(),
    chunks,
  }
}

/* ------------------------------------------------------------------ JSON BM25 读写与打分 */

async function readBm25Store(filePath) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && parsed.papers && parsed.chunks) {
      return parsed
    }
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      // 损坏的缓存索引可安全重建
    }
  }
  return { version: 1, papers: {}, chunks: [] }
}

async function writeBm25Store(filePath, data) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true })
  const tmp = filePath + '.tmp-' + process.pid + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
  await fsp.writeFile(tmp, JSON.stringify(data), 'utf8')
  await fsp.rename(tmp, filePath)
}

function searchBm25Store(indexData, { query, queryTokens, limit, scope, filterTopics }) {
  const chunks = Array.isArray(indexData.chunks) ? indexData.chunks : []
  const papers = indexData.papers && typeof indexData.papers === 'object' ? indexData.papers : {}
  const uniqueQ = [...new Set(queryTokens)]
  const N = chunks.length
  if (N === 0 || uniqueQ.length === 0) return { total: 0, hits: [] }

  let totalLen = 0
  const docFreq = new Map()
  for (const tok of uniqueQ) docFreq.set(tok, 0)

  for (const ch of chunks) {
    const tokLen = ch.length || (Array.isArray(ch.tokens) ? ch.tokens.length : 0)
    totalLen += tokLen
    const tfMap = ch.tf || {}
    for (const q of uniqueQ) {
      if ((tfMap[q] || 0) > 0 || (ch.titleTf && (ch.titleTf[q] || 0) > 0)) {
        docFreq.set(q, docFreq.get(q) + 1)
      }
    }
  }
  const avgdl = Math.max(1, totalLen / N)

  const scored = []
  for (const ch of chunks) {
    if (scope !== 'all' && ch.source !== scope) continue
    const paperMeta = papers[ch.paperId] || { title: ch.rawTitle || ch.paperId, topics: [] }
    if (!topicsIntersect(paperMeta.topics, filterTopics)) continue

    const tfMap = ch.tf || {}
    const titleTfMap = ch.titleTf || {}
    const dl = Math.max(1, ch.length || 1)
    let score = 0
    let matchedTerms = 0

    for (const q of uniqueQ) {
      const bodyTf = tfMap[q] || 0
      const titleTf = titleTfMap[q] || 0
      const combinedTf = bodyTf + titleTf * 2
      if (combinedTf <= 0) continue
      matchedTerms += 1
      const df = docFreq.get(q) || 0
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
      const tfNorm = (combinedTf * (BM25_K1 + 1)) / (combinedTf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgdl)))
      score += idf * tfNorm
    }

    if (score <= 0) continue
    // 覆盖率轻微加权，确保同时命中多词的段落严格优于仅命中单个高频词的段落
    if (uniqueQ.length > 1) {
      score *= 1 + 0.25 * (matchedTerms / uniqueQ.length)
    }

    const page = Number.isInteger(ch.page) && ch.page > 0 ? ch.page : 1
    const sectionId = ch.sectionId || null
    scored.push({
      paperId: ch.paperId,
      title: paperMeta.title || ch.rawTitle || ch.paperId,
      sectionId,
      page,
      blockId: ch.blockId || null,
      snippet: buildSnippet(ch.rawText, uniqueQ),
      score: Number(score.toFixed(6)),
      source: ch.source,
      citationRef: formatCitationRef(ch.paperId, page, sectionId),
    })
  }

  scored.sort((a, b) => (b.score - a.score) || a.paperId.localeCompare(b.paperId) || (a.page - b.page))
  return {
    total: scored.length,
    hits: scored.slice(0, limit),
  }
}

function buildBm25ChunkEntry(chunk) {
  const tf = {}
  for (const tok of chunk.tokens) {
    tf[tok] = (tf[tok] || 0) + 1
  }
  const titleTf = {}
  for (const tok of chunk.titleTokens) {
    titleTf[tok] = (titleTf[tok] || 0) + 1
  }
  return {
    chunkId: chunk.chunkId,
    paperId: chunk.paperId,
    source: chunk.source,
    sectionId: chunk.sectionId,
    page: chunk.page,
    blockId: chunk.blockId,
    rawTitle: chunk.rawTitle,
    rawText: chunk.rawText,
    length: chunk.tokens.length,
    tf,
    titleTf,
  }
}

/* ------------------------------------------------------------------ FTS5 读写与检索 */

function writePaperToFts(db, record) {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('DELETE FROM rag_chunks WHERE paper_id = ?').run(record.paperId)
    db.prepare('INSERT OR REPLACE INTO rag_papers (paper_id, title, topics, updated_at) VALUES (?, ?, ?, ?)').run(
      record.paperId,
      record.title,
      JSON.stringify(record.topics),
      record.updatedAt,
    )
    const insert = db.prepare(`
      INSERT INTO rag_chunks (
        chunk_id, paper_id, source, section_id, page, block_id,
        raw_title, raw_text, title_tokens, tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const ch of record.chunks) {
      insert.run(
        ch.chunkId,
        ch.paperId,
        ch.source,
        ch.sectionId || '',
        ch.page,
        ch.blockId || '',
        ch.rawTitle,
        ch.rawText,
        ch.titleTokens.join(' '),
        ch.tokens.join(' '),
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch {}
    throw error
  }
}

function removePaperFromFts(db, paperId) {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('DELETE FROM rag_chunks WHERE paper_id = ?').run(paperId)
    db.prepare('DELETE FROM rag_papers WHERE paper_id = ?').run(paperId)
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch {}
    throw error
  }
}

function searchFtsStore(db, { queryTokens, limit, scope, filterTopics }) {
  const uniqueQ = [...new Set(queryTokens)]
  if (uniqueQ.length === 0) return { total: 0, hits: [] }

  let allowedPaperIds = null
  if (filterTopics && filterTopics.length > 0) {
    const paperRows = db.prepare('SELECT paper_id, topics FROM rag_papers').all()
    allowedPaperIds = []
    for (const row of paperRows) {
      let paperTopics = []
      try { paperTopics = JSON.parse(row.topics || '[]') } catch {}
      if (topicsIntersect(paperTopics, filterTopics)) allowedPaperIds.push(row.paper_id)
    }
    if (allowedPaperIds.length === 0) return { total: 0, hits: [] }
  }

  const ftsQuery = uniqueQ.map((tok) => `"${tok.replace(/"/g, '""')}"`).join(' OR ')
  const whereParts = ['rag_chunks MATCH ?']
  const params = [ftsQuery]

  if (scope !== 'all') {
    whereParts.push('source = ?')
    params.push(scope)
  }
  if (allowedPaperIds !== null) {
    whereParts.push(`paper_id IN (${allowedPaperIds.map(() => '?').join(',')})`)
    params.push(...allowedPaperIds)
  }

  const whereSql = whereParts.join(' AND ')
  const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM rag_chunks WHERE ${whereSql}`).get(...params)
  const total = Number(totalRow?.cnt || 0)
  if (total === 0) return { total: 0, hits: [] }

  // SQLite bm25() 越小（越负）代表越相关，取反后统一为正分降序排列；
  // rag_chunks 共 10 列（前 8 列 UNINDEXED 权重置 0，第 9 列 title_tokens 2x，第 10 列 tokens 1x）
  const rows = db.prepare(`
    SELECT
      paper_id, source, section_id, page, block_id, raw_title, raw_text,
      (-bm25(rag_chunks, 0, 0, 0, 0, 0, 0, 0, 0, 2.0, 1.0)) AS rank_score
    FROM rag_chunks
    WHERE ${whereSql}
    ORDER BY bm25(rag_chunks, 0, 0, 0, 0, 0, 0, 0, 0, 2.0, 1.0) ASC, paper_id ASC, page ASC
    LIMIT ?
  `).all(...params, limit)

  const hits = rows.map((row) => {
    const pageNum = Number(row.page)
    const page = Number.isInteger(pageNum) && pageNum > 0 ? pageNum : 1
    const sectionId = row.section_id ? String(row.section_id) : null
    const blockId = row.block_id ? String(row.block_id) : null
    const rawScore = Number(row.rank_score)
    return {
      paperId: row.paper_id,
      title: row.raw_title || row.paper_id,
      sectionId,
      page,
      blockId,
      snippet: buildSnippet(row.raw_text, uniqueQ),
      score: Number((Number.isFinite(rawScore) ? Math.max(0.000001, rawScore) : 0.000001).toFixed(6)),
      source: row.source,
      citationRef: formatCitationRef(row.paper_id, page, sectionId),
    }
  })

  return { total, hits }
}

/* ------------------------------------------------------------------ 公开 API */

export async function syncPaperIndex(paperId, deps = {}) {
  const safeId = String(paperId || '').trim()
  if (!safeId) throw new Error('同步索引失败：paperId 不能为空')

  return withSyncQueue(async () => {
    const dataRoot = resolveDataRoot(deps)
    const record = await collectPaperRecord(safeId, deps)
    if (!record) {
      await removePaperInternal(safeId, dataRoot, deps)
      return { paperId: safeId, chunks: 0, counts: { doc: 0, trans: 0, notes: 0 }, removed: true }
    }

    const hasFts = await probeSqliteFts5()
    const externalDb = await isExternalDatabaseMode(deps.store || defaultStore)
    const useFts = hasFts && !externalDb

    // 1) FTS5 启用且尚未生成 BM25 文件时跳过整库 JSON 重写；否则同步更新 BM25 索引
    const bm25File = bm25IndexPath(dataRoot)
    if (!useFts || existsSync(bm25File)) {
      const bm25Data = await readBm25Store(bm25File)
      bm25Data.papers[safeId] = { title: record.title, topics: record.topics, updatedAt: record.updatedAt }
      bm25Data.chunks = bm25Data.chunks.filter((c) => c.paperId !== safeId)
      for (const ch of record.chunks) {
        bm25Data.chunks.push(buildBm25ChunkEntry(ch))
      }
      await writeBm25Store(bm25File, bm25Data)
    }

    // 2) 若当前环境支持 FTS5 且非外部数据库模式，同步更新 FTS5 索引
    if (useFts) {
      await fsp.mkdir(dataRoot, { recursive: true })
      withFtsDb(ftsDbPath(dataRoot), (db) => writePaperToFts(db, record))
    }

    const counts = { doc: 0, trans: 0, notes: 0 }
    for (const ch of record.chunks) {
      if (Object.hasOwn(counts, ch.source)) counts[ch.source] += 1
    }
    return { paperId: safeId, chunks: record.chunks.length, counts }
  })
}

export async function syncPapersIndex(paperIds, deps = {}) {
  const ids = [...new Set((Array.isArray(paperIds) ? paperIds : []).map((id) => String(id || '').trim()).filter(Boolean))]
  if (ids.length === 0) return { papers: 0, chunks: 0, removed: 0 }

  return withSyncQueue(async () => {
    const dataRoot = resolveDataRoot(deps)
    const hasFts = await probeSqliteFts5()
    const externalDb = await isExternalDatabaseMode(deps.store || defaultStore)
    const useFts = hasFts && !externalDb

    const records = []
    const missingIds = []
    let totalChunks = 0
    for (const id of ids) {
      const record = await collectPaperRecord(id, deps)
      if (record) {
        records.push(record)
        totalChunks += record.chunks.length
      } else {
        missingIds.push(id)
      }
    }

    const touchedSet = new Set(ids)
    const bm25File = bm25IndexPath(dataRoot)
    if (!useFts || existsSync(bm25File)) {
      const bm25Data = await readBm25Store(bm25File)
      for (const id of missingIds) delete bm25Data.papers[id]
      bm25Data.chunks = bm25Data.chunks.filter((c) => !touchedSet.has(c.paperId))
      for (const record of records) {
        bm25Data.papers[record.paperId] = { title: record.title, topics: record.topics, updatedAt: record.updatedAt }
        for (const ch of record.chunks) {
          bm25Data.chunks.push(buildBm25ChunkEntry(ch))
        }
      }
      await writeBm25Store(bm25File, bm25Data)
    }

    if (useFts) {
      await fsp.mkdir(dataRoot, { recursive: true })
      withFtsDb(ftsDbPath(dataRoot), (db) => {
        for (const id of missingIds) removePaperFromFts(db, id)
        for (const record of records) writePaperToFts(db, record)
      })
    }

    return { papers: records.length, chunks: totalChunks, removed: missingIds.length }
  })
}

async function removePaperInternal(safeId, dataRoot, deps = {}) {
  const bm25File = bm25IndexPath(dataRoot)
  if (existsSync(bm25File)) {
    const bm25Data = await readBm25Store(bm25File)
    if (bm25Data.papers[safeId] || bm25Data.chunks.some((c) => c.paperId === safeId)) {
      delete bm25Data.papers[safeId]
      bm25Data.chunks = bm25Data.chunks.filter((c) => c.paperId !== safeId)
      await writeBm25Store(bm25File, bm25Data)
    }
  }
  const hasFts = await probeSqliteFts5()
  const externalDb = await isExternalDatabaseMode(deps.store || defaultStore)
  const ftsFile = ftsDbPath(dataRoot)
  if (hasFts && !externalDb && existsSync(ftsFile)) {
    withFtsDb(ftsFile, (db) => removePaperFromFts(db, safeId))
  }
}

export async function removePaperIndex(paperId, deps = {}) {
  const safeId = String(paperId || '').trim()
  if (!safeId) throw new Error('移除索引失败：paperId 不能为空')

  return withSyncQueue(async () => {
    const dataRoot = resolveDataRoot(deps)
    await removePaperInternal(safeId, dataRoot, deps)
    return { paperId: safeId, removed: true }
  })
}

export async function rebuildLibraryIndex(deps = {}) {
  return withSyncQueue(async () => {
    const storeMod = deps.store || defaultStore
    const dataRoot = resolveDataRoot(deps)
    const papers = typeof storeMod.listPapers === 'function' ? await storeMod.listPapers() : []

    const hasFts = await probeSqliteFts5()
    const externalDb = await isExternalDatabaseMode(storeMod)
    const useFts = hasFts && !externalDb
    const bm25File = bm25IndexPath(dataRoot)
    const writeBm25 = !useFts || existsSync(bm25File) || deps.includeBm25 === true

    const bm25Data = { version: 1, papers: {}, chunks: [] }
    const records = []
    let totalChunks = 0
    for (const meta of papers) {
      if (!meta || !meta.id) continue
      const record = await collectPaperRecord(meta.id, deps)
      if (!record) continue
      records.push(record)
      totalChunks += record.chunks.length
      if (writeBm25) {
        bm25Data.papers[record.paperId] = {
          title: record.title,
          topics: record.topics,
          updatedAt: record.updatedAt,
        }
        for (const ch of record.chunks) {
          bm25Data.chunks.push(buildBm25ChunkEntry(ch))
        }
      }
    }

    if (writeBm25) {
      await writeBm25Store(bm25File, bm25Data)
    }

    if (useFts) {
      await fsp.mkdir(dataRoot, { recursive: true })
      withFtsDb(ftsDbPath(dataRoot), (db) => {
        db.exec('BEGIN IMMEDIATE')
        try {
          db.exec('DELETE FROM rag_chunks; DELETE FROM rag_papers;')
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch {}
          throw error
        }
        for (const record of records) {
          writePaperToFts(db, record)
        }
      })
    }

    return {
      papers: records.length,
      chunks: totalChunks,
      citationSample: records[0] ? paperCitation({ paperId: records[0].paperId, page: 1 }) : null,
    }
  })
}

export async function searchLibrary(
  { query = '', limit = DEFAULT_LIMIT, scope = 'all', topics = null, engine = 'auto' } = {},
  deps = {},
) {
  const storeMod = deps.store || defaultStore
  const usedEngine = await resolveEngine(engine, storeMod)
  const cleanScope = String(scope || 'all').trim().toLowerCase()
  if (!VALID_SCOPES.has(cleanScope)) {
    throw new Error('无效的检索范围 scope：' + scope + '（仅支持 all / doc / trans / notes）')
  }
  const safeLimit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(limit) || DEFAULT_LIMIT)))
  const cleanQuery = String(query || '').trim()
  const queryTokens = tokenizeText(cleanQuery)
  if (!cleanQuery || queryTokens.length === 0) {
    return { query: cleanQuery, engine: usedEngine, total: 0, hits: [] }
  }

  const filterTopics = normalizeTopics(topics)
  const dataRoot = resolveDataRoot(deps)

  // 首次检索若索引尚未落盘，自动冷启动构建一次全库索引
  const needsInit = usedEngine === 'fts5' ? !existsSync(ftsDbPath(dataRoot)) : !existsSync(bm25IndexPath(dataRoot))
  if (needsInit) {
    await rebuildLibraryIndex(usedEngine === 'bm25' ? { ...deps, includeBm25: true } : deps)
  }

  if (usedEngine === 'fts5') {
    await fsp.mkdir(dataRoot, { recursive: true })
    const res = withFtsDb(ftsDbPath(dataRoot), (db) =>
      searchFtsStore(db, {
        queryTokens,
        limit: safeLimit,
        scope: cleanScope,
        filterTopics,
      }),
    )
    return { query: cleanQuery, engine: 'fts5', ...res }
  }

  const bm25Data = await readBm25Store(bm25IndexPath(dataRoot))
  const res = searchBm25Store(bm25Data, {
    query: cleanQuery,
    queryTokens,
    limit: safeLimit,
    scope: cleanScope,
    filterTopics,
  })
  return { query: cleanQuery, engine: 'bm25', ...res }
}
