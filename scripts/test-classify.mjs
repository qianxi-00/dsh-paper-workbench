#!/usr/bin/env node
/**
 * 论文自动分类管理（规则 + AI 双层混合）回归测试：
 *   1. 规则引擎优先级：期望分类 > 已有分类复用 > 订阅主题 > 内置学术方向 > arXiv 学科映射 > 中性标题不误判
 *   2. AI 混合引擎：复用已有分类体系、支持 Markdown 包裹 JSON、部分缺项自动回退规则、记录用量
 *   3. 能力降级：无 llm / 无模型 / 模型报错时优雅降级为 rule-fallback，绝不抛出未捕获异常
 *   4. 提示词槽位：classify 槽位可定制、可重置、可预览（协议壳锁定）
 *   5. 批量应用：仅白名单写 topics/tags、防超长与重复、跳过无效项
 *   6. 端到端接线：library.importPath 自动规则兜底（且不覆盖显式指定 topic）、RPC suggest/apply、paper_library 工具
 */
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-classify-'))
process.env.DSH_PAPER_WORKBENCH_DATA = tmpRoot
process.env.PADDLE_OCR_TOKEN = ''

const store = await import('../lib/store.js')
const prompts = await import('../lib/prompts.js')
const classify = await import('../lib/classify.js')
const { createApi } = await import('../lib/index.js')
const { createHandler } = await import('../lib/server.js')
const { createTools } = await import('../lib/tools.js')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log('PASS  ' + name)
  } catch (error) {
    failed += 1
    console.error('FAIL  ' + name)
    console.error(error && error.stack ? error.stack : error)
  }
}

try {
  await check('规则引擎：按期望分类 / 已有分类 / 订阅主题 / 内置方向 / arXiv 分类精准归类，中性标题不误判', async () => {
    // 1. 期望分类最优先
    const rPref = classify.classifyByRules(
      { title: 'Efficient GraphRAG for Long-Context Reasoning', abstract: 'We combine knowledge graphs with retrieval.' },
      { preferredTopics: ['自定义图检索', 'GraphRAG 专题'], existingTopics: ['LLM 与智能体'] },
    )
    assert.equal(rPref.source, 'rule')
    assert.equal(rPref.topic, 'GraphRAG 专题')

    // 2. 复用已有分类（含中文/英文词边界，避免 ai 误伤 train）
    const rExisting = classify.classifyByRules(
      { title: 'FlashAttention-3: Fast and Accurate Attention with Asynchrony', abstract: 'GPU kernel optimization.' },
      { existingTopics: ['FlashAttention', 'LLM 与智能体'] },
    )
    assert.equal(rExisting.topic, 'FlashAttention')
    assert.equal(rExisting.source, 'rule')

    const rNoSubstrFalsePos = classify.classifyByRules(
      { title: 'Training Schedule Analysis on Simple Benchmarks', abstract: 'A study on training schedules.' },
      { existingTopics: ['AI'] },
    )
    assert.equal(rNoSubstrFalsePos.topic, '')
    assert.equal(rNoSubstrFalsePos.source, 'none')

    // 3. 订阅主题命中
    const rSub = classify.classifyByRules(
      { title: 'Adaptive Layout Parsing for Scientific Documents', categories: ['cs.CV'] },
      { subscribedTopics: [{ label: '文档版面解析', categories: ['cs.CV'], keywords: ['layout parsing'] }] },
    )
    assert.equal(rSub.topic, '文档版面解析')

    // 4. 内置高精度规则
    const rBuiltin = classify.classifyByRules({
      title: 'DeepSeek-R1: Incentivizing Reasoning via Reinforcement Learning and GRPO',
      abstract: 'We apply group relative policy optimization for reasoning.',
    })
    assert.equal(rBuiltin.topic, '强化学习与对齐')
    assert.equal(rBuiltin.confidence, 'high')

    // 5. arXiv 分类兜底
    const rArxiv = classify.classifyByRules({
      title: 'A Note on Topological Phases in Lattice Models',
      categories: ['quant-ph', 'cond-mat'],
    })
    assert.equal(rArxiv.topic, '量子物理')
    assert.ok(rArxiv.tags.includes('quant-ph'))

    // 6. 中性普通标题不被强行误分类
    const rNeutral = classify.classifyByRules({
      title: 'Synthetic Paper Sample 2026',
      abstract: 'This is a minimal test file used for unit checks.',
    })
    assert.equal(rNeutral.topic, '')
    assert.equal(rNeutral.source, 'none')
  })

  await check('提示词槽位：classify 槽位纳入规范化、预览、重置并保留只读 JSON 协议壳', async () => {
    assert.ok(prompts.PROMPT_SLOTS.some((s) => s.id === 'classify'))
    const preview = prompts.previewPrompt({
      slot: 'classify',
      config: {
        classify: {
          appendInstructions: '优先使用「智能体系统」和「推理加速」两个分类名',
        },
      },
    })
    assert.equal(preview.slot, 'classify')
    assert.equal(preview.protocolLocked, true)
    assert.match(preview.system, /JSON 数组/)
    assert.match(preview.user, /优先使用「智能体系统」和「推理加速」/)

    const reset = prompts.resetPromptsConfig(
      { classify: { rules: '自定义规则', appendInstructions: '附加规则' } },
      'classify',
    )
    assert.equal(reset.classify.rules, '')
    assert.equal(reset.classify.appendInstructions, '')
  })

  await check('AI + 规则混合引擎：批量调用独立 LLM、支持围栏 JSON、缺项回退规则并记录用量', async () => {
    const papers = [
      { id: 'p-1', title: 'ToolBench: Facilitating Large Language Models to Master Real-World APIs', abstract: 'Tool use benchmark for LLMs.', topics: [], tags: [] },
      { id: 'p-2', title: 'Post-Training Quantization for Efficient Vision Transformers', abstract: 'INT4 quantization for ViT.', topics: [], tags: ['existing-tag'] },
      { id: 'p-3', title: 'Existing Classified Paper', abstract: 'Already organized.', topics: ['我的 Agent 专题'], tags: [] },
    ]
    const llmCalls = []
    const usageLogs = []
    const fakeStore = {
      listPapers: async () => papers,
      getConfig: async () => ({
        ai: { target: 'zh', translateModel: { provider: 'mock', model: 'm-1' } },
        prompts: { classify: { appendInstructions: '严格复用「我的 Agent 专题」' } },
      }),
      updateMeta: async (id, patch) => {
        const target = papers.find((p) => p.id === id)
        if (!target) throw new Error('not found: ' + id)
        Object.assign(target, patch)
        return target
      },
      recordUsage: async (entry) => {
        usageLogs.push(entry)
      },
    }
    const fakeLlm = {
      async *stream(req) {
        llmCalls.push(req)
        // 故意只返回 p-1（且用 ```json 包裹），p-2 缺席以验证自动回退到本地规则引擎！
        yield {
          type: 'text-delta',
          text: '```json\n[{"id":"p-1","topic":"我的 Agent 专题","tags":["Tool Use","Benchmark"],"confidence":"high","reason":"工具调用基准，复用已有 Agent 专题"}]\n```',
        }
        yield { type: 'finish', kind: 'stop', usage: { inputTokens: 120, outputTokens: 45 } }
      },
    }

    const classifier = classify.createClassifier({
      store: fakeStore,
      getServices: () => ({ llm: fakeLlm }),
    })

    const res = await classifier.suggest({ scope: 'unclassified', mode: 'hybrid' })
    assert.equal(llmCalls.length, 1)
    assert.match(llmCalls[0].messages[0].content[0].text, /我的 Agent 专题/)
    assert.match(llmCalls[0].messages[0].content[0].text, /严格复用「我的 Agent 专题」/)
    assert.equal(usageLogs.length, 1)
    assert.equal(usageLogs[0].kind, 'classify')
    assert.equal(res.engine, 'hybrid')
    assert.equal(res.total, 2) // 仅未分类的 p-1, p-2

    const row1 = res.items.find((it) => it.id === 'p-1')
    assert.equal(row1.source, 'ai')
    assert.equal(row1.suggestedTopic, '我的 Agent 专题')
    assert.deepEqual(row1.suggestedTags, ['Tool Use', 'Benchmark'])

    const row2 = res.items.find((it) => it.id === 'p-2')
    assert.equal(row2.source, 'rule')
    assert.equal(row2.suggestedTopic, '推理加速 / 量化 / 注意力')
    assert.ok(row2.suggestedTags.includes('existing-tag'))

    // 应用确认后的结果
    const applied = await classifier.apply([
      { id: 'p-1', topics: [row1.suggestedTopic], tags: row1.suggestedTags },
      { id: 'p-2', topics: [row2.suggestedTopic], tags: row2.suggestedTags },
      { id: '', topics: ['无效'] },
    ])
    assert.equal(applied.updatedCount, 2)
    assert.equal(applied.skipped.length, 1)
    assert.deepEqual(papers.find((p) => p.id === 'p-1').topics, ['我的 Agent 专题'])
    assert.deepEqual(papers.find((p) => p.id === 'p-2').topics, ['推理加速 / 量化 / 注意力'])
  })

  await check('能力降级：模型不可用或报错时自动降级为 rule-fallback 并返回明确原因', async () => {
    const papers = [
      { id: 'p-fb', title: 'Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks', abstract: 'RAG paper.', topics: [], tags: [] },
    ]
    const fakeStore = {
      listPapers: async () => papers,
      getConfig: async () => ({}),
      updateMeta: async (id, patch) => ({ id, ...patch }),
    }
    const classifier = classify.createClassifier({
      store: fakeStore,
      getServices: () => ({}),
    })
    const res = await classifier.suggest({ scope: 'unclassified', mode: 'hybrid' })
    assert.equal(res.engine, 'rule-fallback')
    assert.match(res.llmError, /降级为本地规则/)
    assert.equal(res.items[0].source, 'rule')
    assert.equal(res.items[0].suggestedTopic, '检索增强生成 (RAG)')
  })

  await check('多分类论文未命中 AI/规则建议时不静默丢弃第 2+ 个分类且 changed 为 false', async () => {
    const papers = [
      {
        id: 'p-multi',
        title: 'Generic Archival Note 2026',
        abstract: 'A completely neutral summary with no domain hints.',
        topics: ['方向甲', '方向乙'],
        tags: ['keep-tag'],
      },
    ]
    const fakeStore = {
      listPapers: async () => papers,
      getConfig: async () => ({}),
      updateMeta: async (id, patch) => ({ id, ...patch }),
    }
    const classifier = classify.createClassifier({
      store: fakeStore,
      getServices: () => ({}),
    })
    for (const mode of ['rules', 'hybrid']) {
      const res = await classifier.suggest({ scope: 'all', mode })
      assert.equal(res.items.length, 1)
      const item = res.items[0]
      assert.equal(item.source, 'none')
      assert.deepEqual(item.currentTopics, ['方向甲', '方向乙'])
      assert.deepEqual(item.suggestedTags, ['keep-tag'])
      assert.equal(item.changed, false, `mode=${mode} 未命中建议时多分类论文 changed 必须为 false`)
    }
  })

  await check('server.js 为 library.classify.suggest 透传 AbortSignal，客户端断连可中止后端任务', async () => {
    let seenSignal = null
    let abortedResolve = null
    const abortedPromise = new Promise((resolve) => { abortedResolve = resolve })
    const handler = createHandler({
      prefix: '',
      appDir: tmpRoot,
      api: {
        'library.classify.suggest': async (_args, { signal } = {}) => {
          seenSignal = signal
          return await new Promise((resolve) => {
            if (signal) {
              signal.addEventListener('abort', () => {
                abortedResolve(true)
                resolve({ items: [] })
              }, { once: true })
            }
            setTimeout(() => resolve({ items: [] }), 5000)
          })
        },
      },
    })
    const server = http.createServer((req, res) => {
      handler(req, res)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = server.address().port
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/library.classify.suggest',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Host: `127.0.0.1:${port}`,
        },
      })
      req.on('error', () => {})
      req.write(JSON.stringify({ scope: 'all', mode: 'hybrid' }))
      req.end()
      await new Promise((resolve) => setTimeout(resolve, 60))
      req.destroy()
      const aborted = await Promise.race([
        abortedPromise,
        new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
      ])
      assert.ok(seenSignal, 'library.classify.suggest 应收到 AbortSignal')
      assert.equal(aborted, true, '客户端断连后应触发 signal.aborted')
      assert.equal(seenSignal.aborted, true)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  await check('端到端接线：入库零 Token 规则自动归类（不覆盖显式分类）、RPC suggest/apply 与 Agent 工具', async () => {
    const api = createApi()
    const pdfA = path.join(tmpRoot, 'rag-demo.pdf')
    const pdfB = path.join(tmpRoot, 'manual-topic.pdf')
    const pdfC = path.join(tmpRoot, 'neutral-demo.pdf')
    const mkPdf = (tag) => Buffer.from(`%PDF-1.4\n% ${tag}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n`, 'latin1')
    await Promise.all([fsp.writeFile(pdfA, mkPdf('A')), fsp.writeFile(pdfB, mkPdf('B')), fsp.writeFile(pdfC, mkPdf('C'))])

    // 1. 无显式分类且标题命中规则 -> 自动填好 topics & tags
    const impA = await api['library.importPath']({
      path: pdfA,
      title: 'Hybrid Retrieval-Augmented Generation with Dense Reranking',
      autoClassify: true,
    })
    assert.deepEqual(impA.meta.topics, ['检索增强生成 (RAG)'])

    // 2. 显式指定 topic -> 绝不覆盖
    const impB = await api['library.importPath']({
      path: pdfB,
      title: 'FlashAttention-2: Faster Attention with Better Parallelism',
      topic: '我自己的置顶分类',
    })
    assert.deepEqual(impB.meta.topics, ['我自己的置顶分类'])

    // 3. 中性标题 -> 保持未分类，随后可通过 RPC classify.suggest + apply 整理
    const impC = await api['library.importPath']({
      path: pdfC,
      title: 'Generic Notes 2026',
      abstract: 'Neutral archival reference record 2026 for regression check.',
    })
    assert.deepEqual(impC.meta.topics, [])

    const sug = await api['library.classify.suggest']({ scope: 'unclassified', mode: 'rules' })
    assert.equal(sug.total, 1)
    assert.equal(sug.items[0].id, impC.meta.id)

    const beforeClassifySearch = await api['library.search']({
      query: 'Generic Notes',
      topics: ['基础资料'],
    })
    assert.equal(beforeClassifySearch.hits.length, 0, '应用分类前不应按「基础资料」召回')

    const appRes = await api['library.classify.apply']({
      changes: [{ id: impC.meta.id, topics: ['基础资料'], tags: ['2026', 'Notes'] }],
    })
    assert.equal(appRes.updatedCount, 1)
    const afterC = await api['library.get']({ id: impC.meta.id })
    assert.deepEqual(afterC.meta.topics, ['基础资料'])
    assert.deepEqual(afterC.meta.tags, ['2026', 'Notes'])

    // 3b. classify.apply 与 library.update 后 RAG 索引已实时同步，按新专题/新标题可直接召回
    const searchAfterClassify = await api['library.search']({
      query: 'Generic Notes',
      topics: ['基础资料'],
    })
    assert.ok(
      searchAfterClassify.hits.some((h) => h.paperId === impC.meta.id),
      'library.classify.apply 后按新专题检索应立即召回该论文',
    )

    await api['library.update']({
      id: impC.meta.id,
      patch: { title: 'RagSyncUpdatedTitle99', topics: ['更新同步专题'] },
    })
    const searchAfterUpdate = await api['library.search']({
      query: 'RagSyncUpdatedTitle99',
      topics: ['更新同步专题'],
    })
    assert.ok(
      searchAfterUpdate.hits.some((h) => h.paperId === impC.meta.id),
      'library.update 修改标题与专题后 RAG 检索应立即召回',
    )

    // 4. Agent 工具 paper_library(action="classify_suggest") 可用
    const tools = createTools(api)
    const libTool = tools.find((t) => t.name === 'paper_library')
    const toolRes = await libTool.execute({ action: 'classify_suggest', scope: 'all', mode: 'rules' })
    assert.equal(toolRes.isError, false)
    const parsedTool = JSON.parse(toolRes.text)
    assert.equal(parsedTool.total, 3)
  })
} finally {
  const rag = await import('../lib/rag.js').catch(() => null)
  if (rag && typeof rag.closeRagIndex === 'function') rag.closeRagIndex()
  await store.closeDb().catch(() => {})
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
}

console.log(`\nPASS ${passed} / FAIL ${failed}`)
process.exitCode = failed ? 1 : 0
