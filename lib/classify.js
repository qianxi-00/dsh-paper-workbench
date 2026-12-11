/**
 * 论文自动分类管理引擎（规则 + AI 双层混合）。
 *
 * 设计原则：
 *   1. 第一层（零 Token 规则引擎）：纯函数、同步无网络，供入库自动兜底、离线快速归类
 *      以及 AI 不可用/部分失败时的自动降级。
 *      优先级：用户期望分类 > 论文库已有分类 > 用户订阅主题 > arXiv 官方学科映射 > 高精度内置领域规则。
 *   2. 第二层（AI 智能分类）：复用独立 LLM 通道（不写入 Agent 聊天历史），读取 lib/prompts.js 的
 *      classify 槽位，优先复用已有分类体系并生成精炼 tags 与一句话理由。
 *   3. 严格预览-确认流：suggest 只计算建议不写盘；apply 仅按白名单更新 topics / tags。
 */

import { ARXIV_DOMAINS, resolveSubscribedTopics } from './arxiv.js'
import { composeClassifyPrompt, normalizeTargetLanguage } from './prompts.js'

const MAX_BATCH_PAPERS = 10
const CLASSIFY_TEMPERATURE = 0.1
const CLASSIFY_MAX_TOKENS = 1800
const MAX_TOPIC_LEN = 100
const MAX_TAG_LEN = 40
const MAX_TAGS = 12
const UNCLASSIFIED_LABEL = '未分类'

const CATEGORY_LABEL_MAP = new Map()
const DOMAIN_LABEL_MAP = new Map()
for (const domain of ARXIV_DOMAINS || []) {
  DOMAIN_LABEL_MAP.set(domain.id.toLowerCase(), domain.label)
  for (const cat of domain.categories || []) {
    CATEGORY_LABEL_MAP.set(cat.code.toLowerCase(), {
      code: cat.code,
      label: cat.label,
      domainLabel: domain.label,
    })
  }
}

/**
 * 内置高精度学术研究方向规则（仅在强信号命中时生效，避免对普通/中性测试标题误分类）。
 * strong: 标题命中 +3，摘要命中 +2；weak: 标题命中 +2，摘要命中 +1；阈值 >= 3。
 */
export const BUILTIN_CLASSIFY_RULES = Object.freeze([
  Object.freeze({
    topic: 'LLM 与智能体',
    strong: ['large language model', 'language agent', 'multi-agent', 'autonomous agent', 'agentic', 'tool use', 'tool-use', 'function calling', 'prompt engineering', 'chain-of-thought', '大模型', '智能体'],
    weak: ['llm', 'llms', 'agent', 'agents', 'reasoning', 'planning', 'harness', 'workflow'],
  }),
  Object.freeze({
    topic: '检索增强生成 (RAG)',
    strong: ['retrieval-augmented', 'retrieval augmented', 'graphrag', 'hybrid retrieval', 'dense retrieval', 'reranker', 'reranking', '检索增强'],
    weak: ['rag', 'vector database', 'bm25', 'embedding retrieval', 'chunking'],
  }),
  Object.freeze({
    topic: '多模态与视觉',
    strong: ['vision-language', 'vision language', 'multimodal', 'multi-modal', 'diffusion model', 'text-to-image', 'text-to-video', 'image generation', 'object detection', 'semantic segmentation', '多模态', '计算机视觉'],
    weak: ['vlm', 'mllm', 'clip', 'vit', 'diffusion', '3d gaussian', 'nerf', 'visual'],
  }),
  Object.freeze({
    topic: '模型压缩与推理优化',
    strong: ['flashattention', 'kv cache', 'speculative decoding', 'post-training quantization', 'quantization-aware', 'model compression', 'knowledge distillation', 'mixture of experts', 'inference acceleration', '推理加速', '模型压缩', '量化'],
    weak: ['quantization', 'pruning', 'distillation', 'sparsity', 'lora', 'vllm', 'throughput', 'latency'],
  }),
  Object.freeze({
    topic: '强化学习与对齐',
    strong: ['reinforcement learning', 'rlhf', 'direct preference optimization', 'group relative policy', 'reward model', 'policy optimization', 'preference alignment', '强化学习', '偏好对齐'],
    weak: ['grpo', 'dpo', 'ppo', 'mdp', 'actor-critic', 'alignment'],
  }),
  Object.freeze({
    topic: '文档解析与 OCR',
    strong: ['document layout', 'layout analysis', 'optical character recognition', 'table recognition', 'document understanding', 'pdf parsing', 'formula recognition', '文档解析', '版面分析'],
    weak: ['ocr', 'docvqa', 'handwriting', 'page segmentation'],
  }),
  Object.freeze({
    topic: '代码智能与软件工程',
    strong: ['code generation', 'code llm', 'program synthesis', 'automated program repair', 'software engineering', 'swe-bench', 'repository-level', '代码生成', '软件工程'],
    weak: ['coding agent', 'bug fixing', 'static analysis', 'unit test generation'],
  }),
  Object.freeze({
    topic: '图学习与知识图谱',
    strong: ['graph neural network', 'knowledge graph', 'graph transformer', 'link prediction', 'node classification', '知识图谱', '图神经网络'],
    weak: ['gnn', 'gnns', 'heterogeneous graph', 'citation network'],
  }),
  Object.freeze({
    topic: '机器人与具身智能',
    strong: ['embodied ai', 'embodied agent', 'robotic manipulation', 'visuomotor', 'vision-language-action', 'autonomous driving', '具身智能', '机器人'],
    weak: ['robotics', 'humanoid', 'locomotion', 'grasp', 'navigation'],
  }),
  Object.freeze({
    topic: '信息检索与推荐系统',
    strong: ['recommender system', 'recommendation system', 'collaborative filtering', 'information retrieval', 'search engine', 'click-through rate', '推荐系统', '信息检索'],
    weak: ['ranking', 'query expansion', 'sequential recommendation'],
  }),
  Object.freeze({
    topic: 'AI 安全与隐私',
    strong: ['jailbreak', 'prompt injection', 'adversarial attack', 'red teaming', 'differential privacy', 'federated learning', 'machine unlearning', 'watermarking', '大模型安全', '隐私保护'],
    weak: ['hallucination', 'backdoor', 'poisoning', 'safety alignment'],
  }),
  Object.freeze({
    topic: '生物医学与科学计算',
    strong: ['protein folding', 'drug discovery', 'molecular generation', 'clinical trial', 'medical imaging', 'single-cell', 'alphafold', '生物医学', '药物发现'],
    weak: ['genomics', 'biomedical', 'radiology', 'pathology', 'molecule'],
  }),
])

function messageOf(error) {
  return error && error.message ? error.message : String(error)
}

function escapeRegExp(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function cleanSingleLine(value, maxLen = 100) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

export function sanitizeTopicName(value) {
  const clean = cleanSingleLine(value, MAX_TOPIC_LEN)
  if (!clean || clean === UNCLASSIFIED_LABEL) return ''
  return clean
}

export function sanitizeTags(raw, maxTags = MAX_TAGS) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，;；、\n]+/)
      : []
  const seen = new Set()
  const out = []
  for (const item of list) {
    const clean = cleanSingleLine(item, MAX_TAG_LEN)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
    if (out.length >= maxTags) break
  }
  return out
}

function isAsciiTerm(term) {
  return /^[\x20-\x7e]+$/.test(term)
}

/** 词边界敏感匹配：ASCII 词用边界防子串误伤（如 ai 误中 train），中文按子串匹配。 */
function matchTerm(haystackLower, term) {
  const clean = String(term || '').trim().toLowerCase()
  if (!haystackLower || clean.length < 2) return false
  if (isAsciiTerm(clean)) {
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(clean)}(?:$|[^a-z0-9])`, 'i')
    return re.test(haystackLower)
  }
  return haystackLower.includes(clean)
}

/** 把复合分类名（如「LLM 与智能体」「检索增强生成 (RAG)」）拆成核心可匹配片段。 */
function topicTokens(topicName) {
  const raw = sanitizeTopicName(topicName)
  if (!raw) return []
  const tokens = [raw]
  const parts = raw
    .split(/[()（）/\\|·,，、与和及&\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
  for (const part of parts) {
    if (!tokens.includes(part)) tokens.push(part)
  }
  return tokens
}

function matchTopicList(titleLower, bodyLower, topicNames, sourceLabel) {
  let best = null
  for (const rawName of topicNames || []) {
    const name = sanitizeTopicName(typeof rawName === 'string' ? rawName : rawName && rawName.name)
    if (!name) continue
    let score = 0
    let matchedToken = ''
    if (matchTerm(titleLower, name)) {
      score = 6
      matchedToken = name
    } else if (matchTerm(bodyLower, name)) {
      score = 4
      matchedToken = name
    } else {
      for (const token of topicTokens(name).slice(1)) {
        // 单纯 2 字母的弱英文词（如 cs / ml / ai）仅在精确整名匹配时用，避免宽泛误伤
        if (isAsciiTerm(token) && token.length <= 2) continue
        if (matchTerm(titleLower, token)) {
          score += 3
          if (!matchedToken) matchedToken = token
        } else if (matchTerm(bodyLower, token)) {
          score += 1
          if (!matchedToken) matchedToken = token
        }
      }
    }
    if (score >= 3 && (!best || score > best.score)) {
      best = {
        topic: name,
        score,
        matchedToken,
        confidence: score >= 4 ? 'high' : 'medium',
        reason: `${sourceLabel}命中「${matchedToken || name}」`,
      }
    }
  }
  return best
}

function extractCategories(paper) {
  const list = []
  if (paper && paper.primaryCategory) list.push(String(paper.primaryCategory).trim())
  if (paper && Array.isArray(paper.categories)) {
    for (const c of paper.categories) {
      if (typeof c === 'string' && c.trim()) list.push(c.trim())
    }
  }
  return [...new Set(list)]
}

function mapArxivCategory(categories) {
  for (const code of categories) {
    const meta = CATEGORY_LABEL_MAP.get(code.toLowerCase())
    if (meta) {
      return {
        topic: meta.label,
        tags: categories.slice(0, 3),
        confidence: 'high',
        reason: `arXiv 学科分类 ${meta.code}（${meta.label}）`,
      }
    }
  }
  for (const code of categories) {
    const prefix = code.split('.')[0].toLowerCase()
    const domainLabel = DOMAIN_LABEL_MAP.get(prefix)
    if (domainLabel) {
      return {
        topic: domainLabel,
        tags: categories.slice(0, 3),
        confidence: 'medium',
        reason: `arXiv 领域 ${code}（${domainLabel}）`,
      }
    }
  }
  return null
}

/**
 * 第一层：零 Token 规则自动分类引擎（纯函数）。
 * 返回：{ topic, tags, source: 'rule'|'none', confidence: 'high'|'medium'|'none', reason }
 */
export function classifyByRules(paper, { existingTopics = [], subscribedTopics = [], preferredTopics = [] } = {}) {
  const title = cleanSingleLine(paper && paper.title, 400)
  const abstract = cleanSingleLine(paper && paper.abstract, 1500)
  const snippet = cleanSingleLine(paper && paper.snippet, 800)
  const venue = cleanSingleLine(paper && paper.venue, 120)
  const concepts = Array.isArray(paper && paper.concepts) ? paper.concepts.map((c) => cleanSingleLine(c, 60)).filter(Boolean) : []
  const categories = extractCategories(paper)
  const titleLower = title.toLowerCase()
  const bodyLower = [abstract, snippet, venue, concepts.join(' ')].filter(Boolean).join(' ').toLowerCase()
  const existingTags = sanitizeTags(paper && paper.tags, 8)
  const extraTags = sanitizeTags([...categories.slice(0, 3), ...concepts.slice(0, 3), ...existingTags], 6)

  // 1. 用户显式指定的期望分类目录
  if (Array.isArray(preferredTopics) && preferredTopics.length > 0) {
    const hit = matchTopicList(titleLower, bodyLower, preferredTopics, '期望分类')
    if (hit) {
      return {
        topic: hit.topic,
        tags: sanitizeTags([...extraTags, ...(hit.matchedToken && hit.matchedToken !== hit.topic ? [hit.matchedToken] : [])], 6),
        source: 'rule',
        confidence: hit.confidence,
        reason: hit.reason,
      }
    }
  }

  // 2. 论文库已有分类（优先复用）
  if (Array.isArray(existingTopics) && existingTopics.length > 0) {
    const hit = matchTopicList(titleLower, bodyLower, existingTopics, '复用已有分类')
    if (hit) {
      return {
        topic: hit.topic,
        tags: sanitizeTags([...extraTags, ...(hit.matchedToken && hit.matchedToken !== hit.topic ? [hit.matchedToken] : [])], 6),
        source: 'rule',
        confidence: hit.confidence,
        reason: hit.reason,
      }
    }
  }

  // 3. 用户订阅主题（arXiv categories + keywords）
  if (Array.isArray(subscribedTopics) && subscribedTopics.length > 0) {
    let bestSub = null
    const catSet = new Set(categories.map((c) => c.toLowerCase()))
    for (const sub of subscribedTopics) {
      const label = sanitizeTopicName(sub && sub.label)
      if (!label) continue
      const subCats = Array.isArray(sub.categories) ? sub.categories : Array.isArray(sub.arxivCategories) ? sub.arxivCategories : []
      const subKws = Array.isArray(sub.keywords) ? sub.keywords : []
      const catMatched = subCats.filter((c) => catSet.has(String(c).toLowerCase()))
      const matchedKws = []
      let score = 0
      for (const kw of subKws) {
        if (matchTerm(titleLower, kw)) {
          score += 3
          matchedKws.push(kw)
        } else if (matchTerm(bodyLower, kw)) {
          score += 1.5
          matchedKws.push(kw)
        }
      }
      if (catMatched.length > 0) {
        score += subKws.length === 0 ? 4 : matchedKws.length > 0 ? 3 : 0
      }
      if (score >= 3 && (!bestSub || score > bestSub.score)) {
        bestSub = {
          topic: label,
          score,
          tags: sanitizeTags([...matchedKws.slice(0, 3), ...catMatched.slice(0, 2), ...extraTags], 6),
          confidence: score >= 4 ? 'high' : 'medium',
          reason: matchedKws.length
            ? `匹配订阅主题「${label}」（关键词：${matchedKws.slice(0, 2).join('、')}）`
            : `匹配订阅主题「${label}」（分类：${catMatched.slice(0, 2).join('、')}）`,
        }
      }
    }
    if (bestSub) {
      return {
        topic: bestSub.topic,
        tags: bestSub.tags,
        source: 'rule',
        confidence: bestSub.confidence,
        reason: bestSub.reason,
      }
    }
  }

  // 4. 内置高精度学术研究方向规则（比粗粒度 arXiv 一级代码更贴近细方向）
  let bestRule = null
  for (const rule of BUILTIN_CLASSIFY_RULES) {
    let score = 0
    const matched = []
    for (const term of rule.strong) {
      if (matchTerm(titleLower, term)) {
        score += 3
        matched.push(term)
      } else if (matchTerm(bodyLower, term)) {
        score += 2
        matched.push(term)
      }
    }
    for (const term of rule.weak) {
      if (matchTerm(titleLower, term)) {
        score += 2
        matched.push(term)
      } else if (matchTerm(bodyLower, term)) {
        score += 1
        matched.push(term)
      }
    }
    if (score >= 3 && (!bestRule || score > bestRule.score)) {
      bestRule = {
        topic: rule.topic,
        score,
        matched: [...new Set(matched)].slice(0, 3),
      }
    }
  }
  if (bestRule) {
    return {
      topic: bestRule.topic,
      tags: sanitizeTags([...bestRule.matched, ...extraTags], 6),
      source: 'rule',
      confidence: bestRule.score >= 4 ? 'high' : 'medium',
      reason: `规则匹配关键词：${bestRule.matched.join('、')}`,
    }
  }

  // 5. arXiv 官方分类映射兜底（在线检索入库时自带 categories）
  if (categories.length > 0) {
    const mapped = mapArxivCategory(categories)
    if (mapped) {
      return {
        topic: mapped.topic,
        tags: sanitizeTags([...mapped.tags, ...extraTags], 6),
        source: 'rule',
        confidence: mapped.confidence,
        reason: mapped.reason,
      }
    }
  }

  return {
    topic: '',
    tags: extraTags,
    source: 'none',
    confidence: 'none',
    reason: '未命中静态规则，可启用 AI 智能分类或手动指定',
  }
}

function extractJsonArrayText(raw) {
  const text = String(raw || '').trim()
  if (!text) return ''
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const candidate = (fenced ? fenced[1] : text).trim()
  const start = candidate.indexOf('[')
  const end = candidate.lastIndexOf(']')
  if (start < 0 || end <= start) return ''
  return candidate.slice(start, end + 1)
}

/** 严格解析模型返回的分类 JSON 数组，过滤未知 ID 并规范化字段。 */
export function parseClassifyReply(rawText, expectedIds = []) {
  const jsonSlice = extractJsonArrayText(rawText)
  if (!jsonSlice) return null
  let parsed
  try {
    parsed = JSON.parse(jsonSlice)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  const allowed = new Set((expectedIds || []).map((id) => String(id || '').trim()).filter(Boolean))
  const byId = new Map()
  for (const row of parsed) {
    if (!row || typeof row !== 'object') continue
    const id = cleanSingleLine(row.id, 100)
    if (!id || (allowed.size > 0 && !allowed.has(id))) continue
    const topic = sanitizeTopicName(row.topic ?? (Array.isArray(row.topics) ? row.topics[0] : ''))
    const tags = sanitizeTags(row.tags, 6)
    const rawConf = String(row.confidence || '').trim().toLowerCase()
    const confidence = rawConf === 'high' || rawConf === 'medium' || rawConf === 'low' ? rawConf : 'medium'
    const reason = cleanSingleLine(row.reason, 120) || 'AI 基于标题与摘要归类'
    byId.set(id, { id, topic, tags, confidence, reason })
  }
  return byId
}

function normalizeModel(raw) {
  if (!raw || typeof raw !== 'object') return null
  const provider = String(raw.provider || '').trim()
  const model = String(raw.model || '').trim()
  if (!provider || !model) return null
  const reasoningEffort = typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()
    ? raw.reasoningEffort.trim()
    : undefined
  return reasoningEffort ? { provider, model, reasoningEffort } : { provider, model }
}

function selectionOf(agentDefaultModel) {
  if (!agentDefaultModel) return null
  try {
    const raw = typeof agentDefaultModel.get === 'function'
      ? agentDefaultModel.get()
      : typeof agentDefaultModel.current === 'function'
        ? agentDefaultModel.current()
        : agentDefaultModel.value
    return normalizeModel(raw)
  } catch {
    return null
  }
}

function readServices(getServices) {
  if (typeof getServices !== 'function') return {}
  try {
    return getServices() || {}
  } catch {
    return {}
  }
}

async function collectStream(llm, req) {
  let text = ''
  let finish = null
  let usage = null
  for await (const ev of llm.stream(req)) {
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'text-delta' && typeof ev.text === 'string') text += ev.text
    else if (ev.type === 'usage') usage = ev
    else if (ev.type === 'finish') {
      finish = ev
      if (ev.usage) usage = ev.usage
    }
  }
  return { text, finish, usage }
}

function recordClassifyUsageSafe(store, usage, durationMs, model) {
  if (!store || typeof store.recordUsage !== 'function') return
  if (!usage && !Number.isFinite(durationMs)) return
  try {
    const res = store.recordUsage({
      paperId: '',
      kind: 'classify',
      model: model ? `${model.provider}/${model.model}` : '',
      inputTokens: Number(usage && (usage.inputTokens ?? usage.promptTokens)) || 0,
      outputTokens: Number(usage && (usage.outputTokens ?? usage.completionTokens)) || 0,
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    })
    if (res && typeof res.catch === 'function') res.catch(() => {})
  } catch {
    /* 统计失败不阻断分类流程 */
  }
}

function chunkList(items, size) {
  const out = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function sameStringList(a, b) {
  const left = Array.isArray(a) ? a : []
  const right = Array.isArray(b) ? b : []
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

/**
 * 创建论文自动分类管理器（规则 + AI 混合）。
 * store 需要 listPapers / updateMeta / getConfig，可选 readDoc / recordUsage。
 */
export function createClassifier({ store, getServices } = {}) {
  if (!store || typeof store.listPapers !== 'function' || typeof store.updateMeta !== 'function') {
    throw new Error('createClassifier 缺少 store：无法读写论文库')
  }

  async function snippetOfPaper(paper) {
    if (paper && paper.abstract && String(paper.abstract).trim()) return ''
    if (typeof store.readDoc !== 'function') return ''
    try {
      const doc = await store.readDoc(paper.id)
      if (!doc || !Array.isArray(doc.paragraphs)) return ''
      const pieces = []
      let total = 0
      for (const p of doc.paragraphs) {
        if (!p || !p.text) continue
        if (p.kind && p.kind !== 'body' && p.kind !== 'abstract') continue
        const clean = cleanSingleLine(p.text, 240)
        if (clean.length < 24) continue
        pieces.push(clean)
        total += clean.length
        if (pieces.length >= 2 || total >= 360) break
      }
      return pieces.join(' ').slice(0, 380)
    } catch {
      return ''
    }
  }

  async function suggest({
    scope = 'unclassified',
    paperIds = [],
    mode = 'hybrid',
    preferredTopics = [],
    signal,
  } = {}) {
    const resolvedScope = scope === 'all' || scope === 'selected' ? scope : 'unclassified'
    const resolvedMode = mode === 'rules' || mode === 'ai' ? mode : 'hybrid'
    const prefList = (Array.isArray(preferredTopics)
      ? preferredTopics
      : typeof preferredTopics === 'string'
        ? preferredTopics.split(/[,，;；\n]+/)
        : []
    )
      .map(sanitizeTopicName)
      .filter(Boolean)

    const [papers, config] = await Promise.all([
      store.listPapers(),
      typeof store.getConfig === 'function' ? store.getConfig().catch(() => ({})) : Promise.resolve({}),
    ])

    const topicCounts = new Map()
    for (const p of papers) {
      for (const t of p.topics || []) {
        const clean = sanitizeTopicName(t)
        if (clean) topicCounts.set(clean, (topicCounts.get(clean) || 0) + 1)
      }
    }
    const existingTopics = [...topicCounts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)

    const subscribedTopics = resolveSubscribedTopics(config && config.topics).filter((t) => t.enabled !== false)

    const idSet = new Set((Array.isArray(paperIds) ? paperIds : []).map((x) => String(x || '').trim()).filter(Boolean))
    const targets = papers.filter((p) => {
      if (resolvedScope === 'selected') return idSet.has(p.id)
      if (resolvedScope === 'all') return true
      return !Array.isArray(p.topics) || p.topics.length === 0
    })

    // 为每篇目标论文准备摘要/缓存片段并先跑第一层规则
    const enriched = await Promise.all(
      targets.map(async (paper) => {
        const snippet = await snippetOfPaper(paper)
        const rule = classifyByRules(
          { ...paper, snippet },
          { existingTopics, subscribedTopics, preferredTopics: prefList },
        )
        return { paper, snippet, rule }
      }),
    )

    let engine = resolvedMode === 'rules' ? 'rules' : 'ai'
    let llmError = null
    let modelLabel = ''
    const aiMap = new Map()

    if (resolvedMode !== 'rules' && enriched.length > 0) {
      const services = readServices(getServices)
      const llm = services.llm
      const aiCfg = (config && config.ai) || {}
      let model = selectionOf(services.agentDefaultModel)
      if (!model) model = normalizeModel(aiCfg.translateModel) || normalizeModel(aiCfg.chatModel)

      if (!llm || typeof llm.stream !== 'function') {
        engine = 'rule-fallback'
        llmError = '当前没有可用的模型服务，已自动降级为本地规则分类'
      } else if (!model) {
        engine = 'rule-fallback'
        llmError = '尚未配置可用模型，已自动降级为本地规则分类'
      } else {
        modelLabel = `${model.provider}/${model.model}`
        const targetLang = normalizeTargetLanguage(aiCfg.target || 'zh')
        const promptsCfg = (config && config.prompts) || null
        let anySuccess = false

        for (const batch of chunkList(enriched, MAX_BATCH_PAPERS)) {
          if (signal && signal.aborted) {
            llmError = '分类请求已取消'
            break
          }
          const prompt = composeClassifyPrompt({
            papers: batch.map(({ paper, snippet }) => ({
              id: paper.id,
              title: paper.title,
              year: paper.year,
              venue: paper.venue,
              arxivId: paper.arxivId,
              abstract: paper.abstract || snippet,
              currentTopics: paper.topics || [],
            })),
            existingTopics,
            preferredTopics: prefList,
            subscribedTopics,
            target: targetLang,
            prompts: promptsCfg,
          })
          try {
            const startedAt = performance.now()
            const result = await collectStream(llm, {
              provider: model.provider,
              model: model.model,
              ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
              system: prompt.system,
              temperature: CLASSIFY_TEMPERATURE,
              maxTokens: CLASSIFY_MAX_TOKENS,
              messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }],
              signal,
            })
            const durationMs = Math.max(0, Math.round(performance.now() - startedAt))
            recordClassifyUsageSafe(store, result.usage, durationMs, model)
            if (result.finish && result.finish.kind === 'aborted') {
              llmError = '分类请求已取消'
              break
            }
            if (result.finish && result.finish.kind === 'error') {
              throw new Error(result.finish.message || '模型返回错误')
            }
            const parsed = parseClassifyReply(
              result.text,
              batch.map(({ paper }) => paper.id),
            )
            if (!parsed || parsed.size === 0) {
              throw new Error('模型返回的分类结果不是合法 JSON 数组')
            }
            anySuccess = true
            for (const [id, entry] of parsed.entries()) aiMap.set(id, entry)
          } catch (error) {
            llmError = 'AI 分类调用失败（已保留规则兜底）：' + messageOf(error)
            break
          }
        }
        if (!anySuccess) engine = 'rule-fallback'
        else if (aiMap.size < enriched.length) engine = 'hybrid'
      }
    }

    const items = enriched.map(({ paper, rule }) => {
      const aiHit = aiMap.get(paper.id)
      const currentTopics = Array.isArray(paper.topics) ? paper.topics.filter(Boolean) : []
      const currentTags = Array.isArray(paper.tags) ? paper.tags.filter(Boolean) : []
      let suggestedTopic = ''
      let suggestedTags = currentTags
      let source = 'none'
      let confidence = 'none'
      let reason = ''

      if (aiHit && aiHit.topic) {
        suggestedTopic = aiHit.topic
        suggestedTags = sanitizeTags([...aiHit.tags, ...currentTags], 8)
        source = 'ai'
        confidence = aiHit.confidence
        reason = aiHit.reason
      } else if (rule && rule.topic) {
        suggestedTopic = rule.topic
        suggestedTags = sanitizeTags([...rule.tags, ...currentTags], 8)
        source = 'rule'
        confidence = rule.confidence
        reason = rule.reason
      } else {
        suggestedTopic = currentTopics[0] || ''
        suggestedTags = currentTags
        source = 'none'
        confidence = 'none'
        reason = (rule && rule.reason) || '未能自动确定分类'
      }

      const nextTopics = source === 'none' ? currentTopics : (suggestedTopic ? [suggestedTopic] : [])
      const changed = source !== 'none' && (!sameStringList(currentTopics, nextTopics) || !sameStringList(currentTags, suggestedTags))

      return {
        id: paper.id,
        title: paper.title || paper.id,
        year: paper.year || '',
        currentTopics,
        currentTags,
        suggestedTopic,
        suggestedTags,
        source,
        confidence,
        reason,
        changed,
      }
    })

    return {
      scope: resolvedScope,
      mode: resolvedMode,
      engine,
      model: modelLabel,
      llmError,
      total: items.length,
      matched: items.filter((it) => Boolean(it.suggestedTopic)).length,
      existingTopics,
      items,
    }
  }

  async function apply(changes) {
    if (!Array.isArray(changes)) throw new Error('changes 必须是数组')
    const updated = []
    const skipped = []
    const failed = []

    for (const raw of changes) {
      const id = cleanSingleLine(raw && raw.id, 100)
      if (!id) {
        skipped.push({ id: '', reason: '缺少论文 ID' })
        continue
      }
      const patch = {}
      if (raw && raw.topics !== undefined) {
        const list = Array.isArray(raw.topics) ? raw.topics : [raw.topics]
        patch.topics = [...new Set(list.map(sanitizeTopicName).filter(Boolean))].slice(0, 3)
      } else if (raw && raw.topic !== undefined) {
        const clean = sanitizeTopicName(raw.topic)
        patch.topics = clean ? [clean] : []
      }
      if (raw && raw.tags !== undefined) {
        patch.tags = sanitizeTags(raw.tags, MAX_TAGS)
      }
      if (Object.keys(patch).length === 0) {
        skipped.push({ id, reason: '无有效变更字段' })
        continue
      }
      try {
        const meta = await store.updateMeta(id, patch)
        updated.push({ id: meta.id, title: meta.title, topics: meta.topics || [], tags: meta.tags || [] })
      } catch (error) {
        failed.push({ id, error: messageOf(error) })
      }
    }

    const papers = await store.listPapers().catch(() => [])
    const topicMap = new Map()
    for (const p of papers) {
      for (const t of p.topics || []) topicMap.set(t, (topicMap.get(t) || 0) + 1)
    }
    const topics = [...topicMap.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)

    return {
      updated,
      skipped,
      failed,
      updatedCount: updated.length,
      topics,
    }
  }

  return {
    suggest,
    apply,
  }
}
