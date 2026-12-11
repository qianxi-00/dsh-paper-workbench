/**
 * OpenAlex 引文图谱构建器（零外部依赖，支持离线注入 fetchJson 与本地代理适配）。
 *
 * 设计要点：
 *   - 支持传入本地 paperId（自动通过 DOI / arXiv ID / 规范化标题映射到 OpenAlex Work），
 *     或直接传入 OpenAlex Work ID（W...）、DOI、arXiv ID；
 *   - 严格上限守卫：depth 限定 1..2，maxNodes 默认 60、硬上限 <= 80，超出时截断并标记 truncated=true；
 *   - 本地文库关联仅做只读比对（DOI / arXiv ID / 规范化标题），绝不把远端未入库节点写入本地 index.json 或 papers/；
 *   - 结果缓存于 DATA_ROOT/graph-cache/ 下，命中缓存时仍实时刷新 inLibrary / paperId 状态。
 */
import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { proxyFetch } from './net.js'
import * as defaultStore from './store.js'

const OPENALEX_API = 'https://api.openalex.org'
const DEFAULT_USER_AGENT = 'dsh-paper-workbench/1.1 (+https://github.com/qianxi-00/dsh-paper-workbench)'
const DEFAULT_TIMEOUT_MS = 20000
const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_MAX_NODES = 60
const HARD_MAX_NODES = 80
const MIN_OPENALEX_GAP_MS = 120
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])
const RETRY_DELAYS_MS = [800, 2000]

const SHARED = (globalThis.__pbGraphShared ||= {
  lastNetAt: 0,
  netChain: Promise.resolve(),
})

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

function clampInt(value, fallback, min, max) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(n, min), max)
}

function normalizeDoi(raw) {
  if (typeof raw !== 'string') return null
  const clean = raw
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .trim()
    .toLowerCase()
  if (!clean || !/^10\.\d{4,9}\/\S+$/.test(clean)) return null
  return clean
}

function normalizeArxivId(raw) {
  if (typeof raw !== 'string') return null
  let s = raw.trim()
  if (!s) return null
  s = s
    .replace(/^https?:\/\/arxiv\.org\/(?:abs|pdf)\//i, '')
    .replace(/^arxiv:\s*/i, '')
    .replace(/\.pdf$/i, '')
    .replace(/v\d+$/i, '')
    .trim()
  if (/^\d{4}\.\d{4,5}$/.test(s)) return s
  if (/^[a-z][a-z-]*(?:\.[a-z][a-z-]*)?\/\d{7}$/i.test(s)) return s.toLowerCase()
  return null
}

function normalizeTitle(raw) {
  if (typeof raw !== 'string') return ''
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function extractOpenAlexId(raw) {
  if (typeof raw !== 'string') return null
  const m = /(?:^|\/)(W\d+)$/i.exec(raw.trim())
  return m ? m[1].toUpperCase() : null
}

function encodeDoiPath(doi) {
  return doi.split('/').map((seg) => encodeURIComponent(seg)).join('/')
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function enqueuePoliteRequest(task) {
  const run = SHARED.netChain.then(async () => {
    const wait = SHARED.lastNetAt + MIN_OPENALEX_GAP_MS - Date.now()
    if (wait > 0) await delay(wait)
    SHARED.lastNetAt = Date.now()
    return task()
  })
  SHARED.netChain = run.then(() => undefined, () => undefined)
  return run
}

async function defaultFetchJson(url, { networkConfig, signal, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await enqueuePoliteRequest(() =>
        proxyFetch(url, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'User-Agent': DEFAULT_USER_AGENT,
          },
          timeoutMs,
          proxyConfig: networkConfig,
          signal,
        }),
      )
      if (!res.ok) {
        const err = new Error('OpenAlex 请求失败：HTTP ' + res.status)
        err.status = res.status
        err.retryable = RETRYABLE_STATUS.has(res.status)
        const retryAfter = typeof res.headers?.get === 'function' ? res.headers.get('retry-after') : null
        const retryMs = retryAfter ? Number(retryAfter) * 1000 : NaN
        err.retryAfterMs = Number.isFinite(retryMs) && retryMs > 0 ? Math.min(retryMs, 10000) : null
        throw err
      }
      return await res.json()
    } catch (error) {
      const canRetry = Boolean(error && error.retryable) && attempt <= RETRY_DELAYS_MS.length && !(signal && signal.aborted)
      if (!canRetry) throw error
      const waitMs = error.retryAfterMs || RETRY_DELAYS_MS[attempt - 1]
      await delay(waitMs)
    }
  }
}

async function callFetchJson(fetcher, url) {
  const out = await fetcher(url)
  if (out && typeof out.json === 'function') {
    if (out.ok === false) {
      throw new Error('OpenAlex 请求失败：HTTP ' + (out.status || 'unknown'))
    }
    return await out.json()
  }
  return out
}

function extractArxivFromWork(work, normalizedDoi) {
  const candidates = []
  if (work.ids && typeof work.ids.arxiv === 'string') candidates.push(work.ids.arxiv)
  if (normalizedDoi && /^10\.48550\/arxiv\./i.test(normalizedDoi)) {
    candidates.push(normalizedDoi.replace(/^10\.48550\/arxiv\./i, ''))
  }
  for (const loc of [work.best_oa_location, work.primary_location]) {
    if (loc && typeof loc.pdf_url === 'string') candidates.push(loc.pdf_url)
    if (loc && typeof loc.landing_page_url === 'string') candidates.push(loc.landing_page_url)
  }
  for (const cand of candidates) {
    const id = normalizeArxivId(cand)
    if (id) return id
  }
  return null
}

function normalizeWorkNode(work) {
  if (!work || typeof work !== 'object') return null
  const openalexId = extractOpenAlexId(work.id) || (typeof work.openalexId === 'string' ? work.openalexId : null)
  if (!openalexId) return null
  const doi = normalizeDoi(work.doi)
  const arxivId = extractArxivFromWork(work, doi) || normalizeArxivId(work.arxivId || '')
  const title = String(work.title || work.display_name || '').trim() || openalexId
  const year = Number.isInteger(work.publication_year)
    ? work.publication_year
    : typeof work.publication_date === 'string' && /^\d{4}/.test(work.publication_date)
      ? Number(work.publication_date.slice(0, 4))
      : Number.isInteger(work.year)
        ? work.year
        : null
  const rawCites = work.cited_by_count ?? work.citations ?? 0
  const citations = Number.isFinite(Number(rawCites)) ? Math.max(0, Math.floor(Number(rawCites))) : 0
  const referencedWorks = Array.isArray(work.referenced_works)
    ? work.referenced_works.map(extractOpenAlexId).filter(Boolean)
    : []

  return {
    id: openalexId,
    openalexId,
    doi: doi || null,
    arxivId: arxivId || null,
    title,
    year,
    citations,
    _referencedWorks: referencedWorks,
  }
}

function buildLibraryMatcher(papers) {
  const byDoi = new Map()
  const byArxiv = new Map()
  const byTitle = new Map()

  for (const p of Array.isArray(papers) ? papers : []) {
    if (!p || !p.id) continue
    const doi = normalizeDoi(p.doi)
    if (doi && !byDoi.has(doi)) byDoi.set(doi, p.id)
    const arxiv = normalizeArxivId(p.arxivId)
    if (arxiv && !byArxiv.has(arxiv)) byArxiv.set(arxiv, p.id)
    const normTitle = normalizeTitle(p.title)
    if (normTitle.length >= 6 && !byTitle.has(normTitle)) byTitle.set(normTitle, p.id)
  }

  return function matchPaper(node) {
    if (node.doi) {
      const m = byDoi.get(normalizeDoi(node.doi))
      if (m) return m
    }
    if (node.arxivId) {
      const m = byArxiv.get(normalizeArxivId(node.arxivId))
      if (m) return m
    }
    const nt = normalizeTitle(node.title)
    if (nt.length >= 6) {
      const m = byTitle.get(nt)
      if (m) return m
    }
    return null
  }
}

function annotateNodesWithLibrary(rawNodes, papers) {
  const match = buildLibraryMatcher(papers)
  return rawNodes.map((n) => {
    const matchedId = match(n)
    const out = {
      id: n.id,
      openalexId: n.openalexId,
      doi: n.doi || null,
      arxivId: n.arxivId || null,
      title: n.title,
      year: n.year ?? null,
      citations: Number.isFinite(n.citations) ? n.citations : 0,
      inLibrary: Boolean(matchedId),
    }
    if (matchedId) out.paperId = matchedId
    return out
  })
}

async function resolveRootWork(id, localMeta, fetcher) {
  const rawId = String(id || '').trim()
  const oaFromArg = extractOpenAlexId(rawId)
  const doiFromMeta = localMeta ? normalizeDoi(localMeta.doi) : null
  const doiFromArg = normalizeDoi(rawId)
  const doi = doiFromMeta || doiFromArg

  const arxivFromMeta = localMeta ? normalizeArxivId(localMeta.arxivId) : null
  const arxivFromArg = normalizeArxivId(rawId)
  const arxivId = arxivFromMeta || arxivFromArg

  const oaFromMeta = localMeta ? extractOpenAlexId(localMeta.openalexId) : null
  const candidateUrls = []

  if (oaFromArg) candidateUrls.push(`${OPENALEX_API}/works/${oaFromArg}`)
  if (oaFromMeta && oaFromMeta !== oaFromArg) candidateUrls.push(`${OPENALEX_API}/works/${oaFromMeta}`)
  if (doi) candidateUrls.push(`${OPENALEX_API}/works/https://doi.org/${encodeDoiPath(doi)}`)
  if (arxivId) candidateUrls.push(`${OPENALEX_API}/works/https://doi.org/10.48550/arXiv.${encodeURIComponent(arxivId)}`)

  for (const url of candidateUrls) {
    try {
      const data = await callFetchJson(fetcher, url)
      if (data && typeof data === 'object' && !Array.isArray(data.results) && data.id) {
        return data
      }
      if (data && Array.isArray(data.results) && data.results[0]) {
        return data.results[0]
      }
    } catch {
      // 尝试下一个候选标识符
    }
  }

  const titleQuery = localMeta && localMeta.title ? String(localMeta.title).trim() : ''
  if (titleQuery) {
    const searchUrl = `${OPENALEX_API}/works?search=${encodeURIComponent(titleQuery)}&per-page=3`
    const payload = await callFetchJson(fetcher, searchUrl)
    const results = payload && Array.isArray(payload.results) ? payload.results : []
    if (results.length > 0) {
      const normTarget = normalizeTitle(titleQuery)
      const exact = results.find((w) => normalizeTitle(w?.title || w?.display_name) === normTarget)
      return exact || results[0]
    }
  }

  throw new Error('未能从 OpenAlex 解析目标论文：' + rawId)
}

async function fetchWorksByIds(workIds, fetcher) {
  const unique = [...new Set(workIds.filter(Boolean))]
  if (unique.length === 0) return []

  const byId = new Map()
  // 1) 优先按批（每批最多 50 个）请求 OpenAlex 过滤接口，减少 HTTP 往返
  for (let i = 0; i < unique.length; i += 50) {
    const batch = unique.slice(i, i + 50)
    const batchUrl = `${OPENALEX_API}/works?filter=openalex_id:${batch.join('|')}&per-page=${batch.length}`
    try {
      const payload = await callFetchJson(fetcher, batchUrl)
      const results = payload && Array.isArray(payload.results) ? payload.results : []
      for (const work of results) {
        const oid = extractOpenAlexId(work?.id)
        if (oid) byId.set(oid, work)
      }
    } catch {
      // 批量接口不支持（例如离线单条 mock）时静默降级到逐条查询
    }
  }

  // 2) 对批量未命中的 ID 逐条兜底查询
  const missing = unique.filter((oid) => !byId.has(oid))
  for (const oid of missing) {
    try {
      const work = await callFetchJson(fetcher, `${OPENALEX_API}/works/${oid}`)
      if (work && extractOpenAlexId(work.id)) {
        byId.set(extractOpenAlexId(work.id), work)
      }
    } catch {
      // 单条引用文献拉取失败不中断整张图谱
    }
  }

  return unique.map((oid) => byId.get(oid)).filter(Boolean)
}

async function fetchCitingWorks(workId, limit, fetcher) {
  const perPage = clampInt(limit, 20, 1, 50)
  const url = `${OPENALEX_API}/works?filter=cites:${encodeURIComponent(workId)}&per-page=${perPage}&sort=cited_by_count:desc`
  try {
    const payload = await callFetchJson(fetcher, url)
    const results = payload && Array.isArray(payload.results) ? payload.results : []
    const totalCount = Number(payload?.meta?.count)
    return {
      works: results,
      totalCount: Number.isFinite(totalCount) ? totalCount : results.length,
    }
  } catch {
    return { works: [], totalCount: 0 }
  }
}

function cacheFilePath(dataRoot, cacheKey) {
  const hash = createHash('sha1').update(cacheKey).digest('hex').slice(0, 20)
  return path.join(dataRoot, 'graph-cache', `${hash}.json`)
}

async function readGraphCache(filePath, ttlMs) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.nodes) || !Array.isArray(parsed.edges)) {
      return null
    }
    const age = Date.now() - Number(parsed.cachedAt || 0)
    if (!Number.isFinite(age) || age > ttlMs) return null
    return parsed
  } catch {
    return null
  }
}

async function writeGraphCache(filePath, payload) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true })
  const tmp = filePath + '.tmp-' + process.pid + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
  await fsp.writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  await fsp.rename(tmp, filePath)
}

/**
 * 构建以目标论文为中心的 OpenAlex 引文图谱（cites + cited_by）。
 * 远程未入库节点仅保存在返回值与缓存中，绝不写入本地文献库。
 */
export async function buildCitationGraph(
  { id, depth = 1, maxNodes = DEFAULT_MAX_NODES, fetchJson = null, forceRefresh = false, cacheTtlMs = DEFAULT_CACHE_TTL_MS } = {},
  deps = {},
) {
  const cleanId = String(id || '').trim()
  if (!cleanId) throw new Error('构建引文图谱失败：缺少论文 id')

  const safeDepth = clampInt(depth, 1, 1, 2)
  const safeMaxNodes = clampInt(maxNodes, DEFAULT_MAX_NODES, 1, HARD_MAX_NODES)
  const storeMod = deps.store || defaultStore
  const dataRoot = resolveDataRoot(deps)

  const localPapers = typeof storeMod.listPapers === 'function' ? await storeMod.listPapers().catch(() => []) : []
  const localMeta = localPapers.find((p) => p && p.id === cleanId) || null

  const cacheKey = JSON.stringify({
    id: cleanId,
    doi: localMeta ? normalizeDoi(localMeta.doi) : null,
    arxivId: localMeta ? normalizeArxivId(localMeta.arxivId) : null,
    depth: safeDepth,
    maxNodes: safeMaxNodes,
  })
  const cacheFile = cacheFilePath(dataRoot, cacheKey)

  if (!forceRefresh) {
    const cached = await readGraphCache(cacheFile, Math.max(0, Number(cacheTtlMs) || DEFAULT_CACHE_TTL_MS))
    if (cached) {
      return {
        rootId: cached.rootId,
        rootTitle: cached.rootTitle,
        nodes: annotateNodesWithLibrary(cached.nodes, localPapers),
        edges: cached.edges,
        truncated: Boolean(cached.truncated),
        cached: true,
      }
    }
  }

  let netConfig = deps.networkConfig
  if (netConfig === undefined && !fetchJson && typeof storeMod.getConfig === 'function') {
    netConfig = await storeMod.getConfig().then((c) => c?.network).catch(() => undefined)
  }
  const fetcher = typeof fetchJson === 'function'
    ? fetchJson
    : (url) => defaultFetchJson(url, { networkConfig: netConfig, signal: deps.signal })

  const rootWork = await resolveRootWork(cleanId, localMeta, fetcher)
  const rootNode = normalizeWorkNode(rootWork)
  if (!rootNode) throw new Error('OpenAlex 返回的论文节点缺少有效 ID')

  const nodeMap = new Map([[rootNode.id, rootNode]])
  const edgeKeys = new Set()
  const edges = []
  let truncated = false

  const addEdge = (from, to, relation) => {
    const k = `${from}|${to}|${relation}`
    if (edgeKeys.has(k)) return
    edgeKeys.add(k)
    edges.push({ from, to, relation })
  }

  const queue = [{ node: rootNode, depth: 0 }]
  const expandedIds = new Set()

  while (queue.length > 0) {
    const { node: curNode, depth: curDepth } = queue.shift()
    if (curDepth >= safeDepth || expandedIds.has(curNode.id)) continue
    expandedIds.add(curNode.id)

    const refIds = (curNode._referencedWorks || []).filter((rid) => rid !== curNode.id)
    const remainingBudget = safeMaxNodes - nodeMap.size

    // 已在图中的引用边先直接补全（不占用新增节点配额）
    const unseenRefIds = []
    for (const rid of refIds) {
      if (nodeMap.has(rid)) {
        addEdge(curNode.id, rid, 'cites')
      } else if (!unseenRefIds.includes(rid)) {
        unseenRefIds.push(rid)
      }
    }

    // 均分剩余预算给参考文献（cites）与施引文献（cited_by），确保双向引文均有机会展示
    const citeTargetBudget = remainingBudget > 0 ? Math.max(1, Math.floor(remainingBudget / 2)) : 0
    const refQuota = remainingBudget > 0
      ? Math.min(unseenRefIds.length, Math.max(Math.ceil(remainingBudget / 2), remainingBudget - citeTargetBudget))
      : 0
    const selectedRefIds = unseenRefIds.slice(0, refQuota)
    const leftoverRefIds = unseenRefIds.slice(refQuota)

    if (selectedRefIds.length > 0) {
      const refWorks = await fetchWorksByIds(selectedRefIds, fetcher)
      for (const rw of refWorks) {
        const refNode = normalizeWorkNode(rw)
        if (!refNode) continue
        if (!nodeMap.has(refNode.id)) {
          if (nodeMap.size >= safeMaxNodes) {
            truncated = true
            continue
          }
          nodeMap.set(refNode.id, refNode)
          if (curDepth + 1 < safeDepth) queue.push({ node: refNode, depth: curDepth + 1 })
        }
        addEdge(curNode.id, refNode.id, 'cites')
      }
    }

    const afterRefRemaining = safeMaxNodes - nodeMap.size
    if (afterRefRemaining > 0) {
      const { works: citingWorks, totalCount } = await fetchCitingWorks(curNode.id, Math.min(50, afterRefRemaining + 5), fetcher)
      if (totalCount > afterRefRemaining) {
        truncated = true
      }
      for (const cw of citingWorks) {
        const citeNode = normalizeWorkNode(cw)
        if (!citeNode || citeNode.id === curNode.id) continue
        if (!nodeMap.has(citeNode.id)) {
          if (nodeMap.size >= safeMaxNodes) {
            truncated = true
            continue
          }
          nodeMap.set(citeNode.id, citeNode)
          if (curDepth + 1 < safeDepth) queue.push({ node: citeNode, depth: curDepth + 1 })
        }
        addEdge(curNode.id, citeNode.id, 'cited_by')
      }
    } else {
      // 节点预算已满时检查是否存在未展开的施引文献以准确报告 truncated
      const { works: probeCites, totalCount } = await fetchCitingWorks(curNode.id, 1, fetcher)
      if (totalCount > 0 || probeCites.length > 0) {
        for (const cw of probeCites) {
          const cid = extractOpenAlexId(cw?.id)
          if (cid && nodeMap.has(cid) && cid !== curNode.id) {
            addEdge(curNode.id, cid, 'cited_by')
          } else if (cid && cid !== curNode.id) {
            truncated = true
          }
        }
        if (totalCount > probeCites.length) truncated = true
      }
    }

    // 若施引文献未用满预算，则把剩余配额回填给未展开的参考文献，避免无谓截断
    if (leftoverRefIds.length > 0) {
      const backfillBudget = safeMaxNodes - nodeMap.size
      if (backfillBudget > 0) {
        const extraIds = leftoverRefIds.slice(0, backfillBudget)
        const extraWorks = await fetchWorksByIds(extraIds, fetcher)
        for (const rw of extraWorks) {
          const refNode = normalizeWorkNode(rw)
          if (!refNode) continue
          if (!nodeMap.has(refNode.id)) {
            if (nodeMap.size >= safeMaxNodes) {
              truncated = true
              continue
            }
            nodeMap.set(refNode.id, refNode)
            if (curDepth + 1 < safeDepth) queue.push({ node: refNode, depth: curDepth + 1 })
          }
          addEdge(curNode.id, refNode.id, 'cites')
        }
        if (leftoverRefIds.length > extraIds.length) truncated = true
      } else {
        truncated = true
      }
    }
  }

  const rawNodes = [...nodeMap.values()].map(({ _referencedWorks, ...rest }) => rest)
  await writeGraphCache(cacheFile, {
    cachedAt: Date.now(),
    rootId: rootNode.id,
    rootTitle: rootNode.title,
    nodes: rawNodes,
    edges,
    truncated,
  })

  return {
    rootId: rootNode.id,
    rootTitle: rootNode.title,
    nodes: annotateNodesWithLibrary(rawNodes, localPapers),
    edges,
    truncated,
    cached: false,
  }
}
