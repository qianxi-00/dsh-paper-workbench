#!/usr/bin/env node
/**
 * v2.0.0 Wave 2 后端总装端到端回归测试：
 *   - Epic 2A: citations.export / citations.importBib / citations.importZotero (+ RAG 同步)
 *   - Epic 2B: clips.save / clips.list / clips.delete / doc.formulas / GET|HEAD /api/clip
 *   - Epic 2C: zhpdf.* (zh-only / interleaved / side-by-side / start / autoFit / minFontSize) + GET|HEAD /api/zhpdf?mode=...
 *   - Epic 2D: library.search / library.reindex / graph.build / explain.export + RAG 自动增删同步
 *   - Tools: paper_citations / paper_search_library / paper_citation_graph + paper_explain R0/R1/R2
 *   - Auth & Security: connection.requestRejection(req) (401/403/503) + BINARY_HOOKS 防路径泄露
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import fs, { promises as fsp } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const ownTmp = !process.env.DSH_PAPER_WORKBENCH_DATA
const tmpRoot = ownTmp
  ? fs.mkdtempSync(path.join(os.tmpdir(), 'pb-v2-wiring-'))
  : process.env.DSH_PAPER_WORKBENCH_DATA
if (ownTmp) process.env.DSH_PAPER_WORKBENCH_DATA = tmpRoot

const store = await import('../lib/store.js')
const host = await import('../lib/index.js')
const { createTools } = await import('../lib/tools.js')
const { findPython } = await import('../lib/pdf.js')
const rag = await import('../lib/rag.js')

let hasSqlite = false
try {
  const sqliteMod = await import('node:sqlite')
  hasSqlite = typeof sqliteMod?.DatabaseSync === 'function'
} catch {
  hasSqlite = false
}

let pass = 0
let skipCount = 0
let fail = 0
function check(name, cond, detail = '') {
  if (cond) {
    pass += 1
    console.log('PASS  ' + name + (detail ? '  ' + detail : ''))
  } else {
    fail += 1
    console.log('FAIL  ' + name + (detail ? '  ' + detail : ''))
  }
}
function skip(name, detail = '') {
  skipCount += 1
  console.log('SKIP  ' + name + (detail ? '  ' + detail : ''))
}

async function createSamplePdf(outPath, title = 'Wiring Probe Paper') {
  const py = await findPython()
  assert.ok(py?.python, '需要可用 Python + PyMuPDF 生成合成 PDF')
  const script = [
    'import fitz, sys',
    'doc = fitz.open()',
    'p = doc.new_page(width=595, height=842)',
    'p.insert_text((72, 72), sys.argv[2], fontsize=16)',
    'p.insert_text((72, 110), "1 Introduction", fontsize=13)',
    'p.insert_text((72, 140), "We study bilingual attention alignment with equation $E = mc^2$ in SRAM.", fontsize=10.5)',
    'doc.save(sys.argv[1])',
  ].join('\n')
  execFileSync(py.python, ['-c', script, outPath, title], { stdio: 'pipe' })
}

async function buildSyntheticZoteroDb(dbPath, storageDir, pdfSource) {
  const { DatabaseSync } = await import('node:sqlite')
  await fsp.mkdir(path.join(storageDir, 'ZKEY1'), { recursive: true })
  await fsp.copyFile(pdfSource, path.join(storageDir, 'ZKEY1', 'zotero-paper.pdf'))
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT NOT NULL);
    CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT NOT NULL);
    CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER NOT NULL, dateAdded TEXT, dateModified TEXT, key TEXT NOT NULL);
    CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
    CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
    CREATE TABLE itemData (itemID INTEGER NOT NULL, fieldID INTEGER NOT NULL, valueID INTEGER NOT NULL);
    CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT NOT NULL);
    CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER DEFAULT 0);
    CREATE TABLE itemCreators (itemID INTEGER NOT NULL, creatorID INTEGER NOT NULL, creatorTypeID INTEGER NOT NULL, orderIndex INTEGER NOT NULL);
    CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT NOT NULL, parentCollectionID INTEGER, key TEXT NOT NULL);
    CREATE TABLE collectionItems (collectionID INTEGER NOT NULL, itemID INTEGER NOT NULL);
    CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);
    INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment');
    INSERT INTO fields VALUES (1, 'title'), (2, 'date'), (3, 'DOI');
    INSERT INTO creatorTypes VALUES (1, 'author');
    INSERT INTO items VALUES (1, 1, '2025-01-01', '2025-01-01', 'PKEY1'), (2, 2, '2025-01-01', '2025-01-01', 'ZKEY1');
    INSERT INTO itemDataValues VALUES (1, 'Zotero Wired Attention'), (2, '2025'), (3, '10.1234/zotero.wire.1');
    INSERT INTO itemData VALUES (1, 1, 1), (1, 2, 2), (1, 3, 3);
    INSERT INTO creators VALUES (1, 'Ada', 'Lovelace', 0);
    INSERT INTO itemCreators VALUES (1, 1, 1, 0);
    INSERT INTO collections VALUES (1, 'Systems', NULL, 'COL1');
    INSERT INTO collectionItems VALUES (1, 1);
    INSERT INTO itemAttachments VALUES (2, 1, 0, 'application/pdf', 'storage:zotero-paper.pdf');
  `)
  db.close()
}

async function main() {
  await store.setConfig({
    network: { mode: 'direct' },
    workspace: { title: 'WiringTest', path: path.join(tmpRoot, 'ws') },
  })

  // 启动带宿主 connection 鉴权网关的 HTTP 服务器
  let connection = { requestRejection: () => undefined }
  let route = null
  const registeredTools = new Map()
  const ctx = {
    get(name) {
      if (name === 'webServer') return { register(value) { route = value; return () => {} } }
      if (name === 'connection') return connection
    },
    tools: {
      register(tool) {
        registeredTools.set(tool.name, tool)
        return () => registeredTools.delete(tool.name)
      },
    },
    inject: () => {},
    effect(fn) { return fn() },
  }
  host.apply(ctx)
  assert.ok(route && typeof route.handler === 'function', 'webServer 路由必须挂载')

  const server = http.createServer((req, res) => {
    Promise.resolve(route.handler(req, res)).catch((err) => {
      res.writeHead(500)
      res.end(err.message)
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = `http://127.0.0.1:${server.address().port}/paper-workbench`

  const rpc = async (method, args = {}) => {
    const res = await fetch(`${baseUrl}/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    })
    assert.equal(res.status, 200, `RPC ${method} HTTP status`)
    const payload = await res.json()
    assert.equal(payload.ok, true, `RPC ${method} failed: ${payload.error}`)
    return payload.value
  }

  try {
    const api = host.createApi()

    // 1. 导入论文并验证 RAG 自动索引
    const pdf1 = path.join(tmpRoot, 'sample1.pdf')
    await createSamplePdf(pdf1, 'Wiring Probe Paper')
    const imported = await rpc('library.importPath', { path: pdf1, title: 'Wiring Probe Paper', topic: 'WiringTopic' })
    const paperId = imported.meta.id
    check('library.importPath 成功入库', Boolean(paperId))

    // 触发 doc.build 与 doc.formulas
    await rpc('doc.build', { id: paperId })
    const formulas = await rpc('doc.formulas', { id: paperId, query: 'mc^2' })
    check('doc.formulas 命中行内公式', formulas.matched >= 1 && formulas.formulas[0].tex.includes('mc^2'))

    // 2. Epic 2B: clips.save (saveToNote -> RAG sync) + /api/clip GET/HEAD/ETag/304/400/404/405
    const savedClip = await rpc('clips.save', {
      id: paperId,
      page: 1,
      bbox: [0.05, 0.05, 0.9, 0.25],
      scale: 2.0,
      caption: 'Intro Region',
      saveToNote: true,
    })
    check('clips.save 返回 clipId 与 url', /^clip-/.test(savedClip.clipId) && savedClip.url.includes('/api/clip'))
    const listedClips = await rpc('clips.list', { id: paperId })
    check('clips.list 列出已保存截图', listedClips.clips.length === 1 && listedClips.clips[0].clipId === savedClip.clipId)

    const clipGet = await fetch(`${baseUrl}/api/clip?id=${encodeURIComponent(paperId)}&clipId=${encodeURIComponent(savedClip.clipId)}`)
    const clipBuf = Buffer.from(await clipGet.arrayBuffer())
    check('GET /api/clip 返回 PNG 与 ETag', clipGet.status === 200 && clipGet.headers.get('content-type') === 'image/png' && Boolean(clipGet.headers.get('etag')) && clipBuf.length > 8)

    const clip304 = await fetch(`${baseUrl}/api/clip?id=${encodeURIComponent(paperId)}&clipId=${encodeURIComponent(savedClip.clipId)}`, {
      headers: { 'If-None-Match': clipGet.headers.get('etag') },
    })
    check('GET /api/clip 支持 ETag 304', clip304.status === 304)

    const clipHead = await fetch(`${baseUrl}/api/clip?id=${encodeURIComponent(paperId)}&clipId=${encodeURIComponent(savedClip.clipId)}`, { method: 'HEAD' })
    check('HEAD /api/clip 返回 200 空体', clipHead.status === 200 && (await clipHead.text()) === '')

    const clipPostBlocked = await fetch(`${baseUrl}/api/clipImage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    check('POST /api/clipImage 被 BINARY_HOOKS 拦截返回 404', clipPostBlocked.status === 404)

    // 3. Epic 2D: RAG 检索在 saveToNote / studyNotes.save / reindex 后立即可查
    const noteSearch = await rpc('library.search', { query: 'Intro Region', scope: 'notes' })
    check('clips.save(saveToNote) 自动同步 RAG 检索命中', noteSearch.total >= 1 && noteSearch.hits[0].paperId === paperId)

    await rpc('studyNotes.save', {
      id: paperId,
      note: { title: '接线验证笔记', page: 1, markdown: '关键发现：ZirconiumQuantumAnchor 提升对齐。' },
    })
    const snHit = await rpc('library.search', { query: 'ZirconiumQuantumAnchor', scope: 'notes' })
    check('studyNotes.save 自动同步 RAG 检索命中', snHit.total >= 1 && snHit.hits[0].citationRef.includes(paperId))

    const reindexed = await rpc('library.reindex', { id: paperId })
    check('library.reindex 单篇重建索引返回 chunks', reindexed.paperId === paperId && reindexed.chunks > 0)

    const exportedReview = await rpc('explain.export', { id: paperId, template: 'review', includeNotes: true })
    check('explain.export 生成 review 导出且含 [R0', exportedReview.template === 'review' && exportedReview.markdown.includes('[R0'))

    // 4. Epic 2A: citations.export / citations.importBib / citations.importZotero
    const citExp = await rpc('citations.export', { ids: [paperId], format: 'ieee' })
    check('citations.export 返回 IEEE 引文', citExp.format === 'ieee' && citExp.count === 1 && citExp.text.includes('Wiring Probe Paper'))

    const bibText = `@inproceedings{wiring2026,\n  title={BibTeX Synced Paper},\n  author={Grace Hopper},\n  year={2026},\n  doi={10.1000/bib.sync.2026},\n  abstract={UniqueBibtexAbstractToken demonstrates automatic RAG indexing.}\n}`
    const dryBib = await rpc('citations.importBib', { text: bibText, format: 'bibtex', dryRun: true, allowMetadataOnly: true })
    check('citations.importBib dryRun 不入库', dryBib.imported === 1 && dryBib.items[0].dryRun === true)

    const realBib = await rpc('citations.importBib', { text: bibText, format: 'bibtex', topic: 'BibTopic', allowMetadataOnly: true })
    check('citations.importBib 正式入库', realBib.imported === 1 && Boolean(realBib.items[0].paperId))

    const bibRag = await rpc('library.search', { query: 'UniqueBibtexAbstractToken' })
    check('citations.importBib 导入后自动同步 RAG', bibRag.total >= 1 && bibRag.hits.some((h) => h.paperId === realBib.items[0].paperId))

    const zotDb = path.join(tmpRoot, 'zotero.sqlite')
    if (hasSqlite) {
      const zotStorage = path.join(tmpRoot, 'zotero-storage')
      const pdf2 = path.join(tmpRoot, 'sample2.pdf')
      await createSamplePdf(pdf2, 'Zotero Wired Attention')
      await buildSyntheticZoteroDb(zotDb, zotStorage, pdf2)
      const zotRes = await rpc('citations.importZotero', { dbPath: zotDb, storageDir: zotStorage, collection: 'Systems' })
      check('citations.importZotero 导入 Zotero 文献并同步 RAG', zotRes.imported === 1 && (await rpc('library.search', { query: 'Zotero Wired Attention' })).total >= 1)
    } else {
      await fsp.writeFile(zotDb, 'SQLite format 3\0node20-placeholder')
      const zotErrRes = await fetch(`${baseUrl}/api/citations.importZotero`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dbPath: zotDb }),
      })
      const zotErrBody = await zotErrRes.json()
      check(
        'citations.importZotero 在无 node:sqlite 时返回 Node >= 22.5 中文提示',
        zotErrRes.status === 200 && zotErrBody.ok === false && /Node\.js >= 22\.5/.test(zotErrBody.error || ''),
      )
      skip('citations.importZotero 合成 SQLite 导入并同步 RAG', '当前 Node 缺少 node:sqlite')
    }

    // 5. Epic 2C: zhpdf.* (zh-only / interleaved / side-by-side) + /api/zhpdf?mode=...
    const docBuilt = await rpc('doc.get', { id: paperId })
    const entries = {}
    for (const p of docBuilt.doc.paragraphs || []) {
      if (p.hash) entries[p.hash] = { zh: '测试中文段落内容。' }
    }
    for (const s of docBuilt.doc.sections || []) {
      if (s.hash) entries['t:' + s.hash] = { zh: '测试章节标题' }
    }
    await store.mergeTrans(paperId, { target: 'zh', entries })

    const builtDefault = await rpc('zhpdf.build', { id: paperId })
    const builtInter = await rpc('zhpdf.build', { id: paperId, mode: 'interleaved', autoFit: true, minFontSize: 5.5 })
    const builtSide = await rpc('zhpdf.build', { id: paperId, mode: 'side-by-side', autoFit: true, minFontSize: 6.0 })
    check(
      'zhpdf.build 支持 3 种模式且默认向后兼容 zh-only',
      builtDefault.mode === 'zh-only' && builtInter.mode === 'interleaved' && builtSide.mode === 'side-by-side' &&
        builtInter.pages === builtDefault.pages * 2 && builtSide.pages === builtDefault.pages,
    )

    const statusInter = await rpc('zhpdf.status', { id: paperId, mode: 'interleaved' })
    check('zhpdf.status 按 mode 返回状态', statusInter.exists === true && statusInter.mode === 'interleaved' && !statusInter.stale)

    for (const [qMode, expectedFile] of [
      ['', 'paper-zh.pdf'],
      ['zh-only', 'paper-zh.pdf'],
      ['interleaved', 'paper-bilingual-interleaved.pdf'],
      ['side-by-side', 'paper-bilingual-side-by-side.pdf'],
    ]) {
      const qs = qMode ? `id=${encodeURIComponent(paperId)}&mode=${encodeURIComponent(qMode)}` : `id=${encodeURIComponent(paperId)}`
      const res = await fetch(`${baseUrl}/api/zhpdf?${qs}`)
      const bytes = Buffer.from(await res.arrayBuffer())
      const disp = res.headers.get('content-disposition') || ''
      check(
        `GET /api/zhpdf?mode=${qMode || '(omit)'} 返回 ${expectedFile}`,
        res.status === 200 &&
          res.headers.get('content-type') === 'application/pdf' &&
          disp.includes(expectedFile) &&
          Boolean(res.headers.get('etag')) &&
          bytes.subarray(0, 5).toString('latin1') === '%PDF-',
      )
      const res304 = await fetch(`${baseUrl}/api/zhpdf?${qs}`, { headers: { 'If-None-Match': res.headers.get('etag') } })
      check(`GET /api/zhpdf?mode=${qMode || '(omit)'} ETag 304`, res304.status === 304)
    }

    const zhBadMode = await fetch(`${baseUrl}/api/zhpdf?id=${encodeURIComponent(paperId)}&mode=invalid-mode`)
    const zhPost = await fetch(`${baseUrl}/api/zhpdf?id=${encodeURIComponent(paperId)}`, { method: 'POST', body: '{}' })
    const zhFileHook = await fetch(`${baseUrl}/api/zhpdfFile`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    check('GET /api/zhpdf 非法 mode 返回 400 / 非 GET 返回 405 / POST zhpdfFile 拦截', zhBadMode.status === 400 && zhPost.status === 405 && zhFileHook.status === 404)

    await rpc('zhpdf.clear', { id: paperId, mode: 'interleaved' })
    const zhMissingInter = await fetch(`${baseUrl}/api/zhpdf?id=${encodeURIComponent(paperId)}&mode=interleaved`)
    const zhStatusAfterClear = await rpc('zhpdf.status', { id: paperId, mode: 'interleaved' })
    check(
      'zhpdf.clear 指定 mode 后该模式 /api/zhpdf 返回 404、清理任务状态且不影响 zh-only',
      zhMissingInter.status === 404 &&
        zhStatusAfterClear.exists === false &&
        zhStatusAfterClear.job === null &&
        (await fetch(`${baseUrl}/api/zhpdf?id=${encodeURIComponent(paperId)}`)).status === 200,
    )

    // 6. graph.build (offline via api['graph.build'] with injected fetchJson)
    const graphRes = await api['graph.build']({
      id: paperId,
      depth: 1,
      maxNodes: 10,
      forceRefresh: true,
      fetchJson: async (url) => {
        if (url.includes('/works?search=')) {
          return {
            results: [{
              id: 'https://openalex.org/W999',
              title: 'Wiring Probe Paper',
              publication_year: 2026,
              cited_by_count: 5,
              ids: { openalex: 'https://openalex.org/W999' },
              referenced_works: ['https://openalex.org/W100'],
            }],
          }
        }
        if (url.includes('W100')) {
          return {
            results: [{
              id: 'https://openalex.org/W100',
              title: 'Cited Foundation',
              publication_year: 2024,
              cited_by_count: 10,
              ids: { openalex: 'https://openalex.org/W100' },
              referenced_works: [],
            }],
          }
        }
        return { meta: { count: 0 }, results: [] }
      },
    })
    check('graph.build 离线构建引文图谱并关联本地库', graphRes.rootId === 'W999' && graphRes.nodes.some((n) => n.inLibrary && n.paperId === paperId) && graphRes.edges.length >= 1)

    // 7. 彻底删除后 RAG 索引自动清除 + clips.delete
    await rpc('clips.delete', { id: paperId, clipId: savedClip.clipId })
    check('clips.delete 删除成功且 /api/clip 返回 404', (await fetch(`${baseUrl}/api/clip?id=${encodeURIComponent(paperId)}&clipId=${encodeURIComponent(savedClip.clipId)}`)).status === 404)

    const removed = await rpc('library.remove', { id: paperId })
    const afterSoftDel = await rpc('library.search', { query: 'ZirconiumQuantumAnchor' })
    check('library.remove 后 RAG 检索不再命中', afterSoftDel.total === 0)

    await rpc('trash.purge', { name: path.basename(removed.trashed) })
    const afterPurge = await rpc('library.search', { query: 'ZirconiumQuantumAnchor' })
    check('trash.purge 彻底删除后 RAG 检索保持清空', afterPurge.total === 0)

    // 8. 宿主 connection.requestRejection 鉴权守卫覆盖新端点
    connection = { requestRejection: () => 401 }
    for (const ep of [
      `/api/zhpdf?id=${encodeURIComponent(paperId)}`,
      `/api/clip?id=${encodeURIComponent(paperId)}&clipId=${encodeURIComponent(savedClip.clipId)}`,
      '/api/citations.export',
      '/api/library.search',
    ]) {
      const r = await fetch(`${baseUrl}${ep}`, { method: ep.includes('?') ? 'GET' : 'POST' })
      check(`connection=401 拒绝 ${ep}`, r.status === 401)
    }

    // 9. Agent 工具注册表核验（13 工具）
    const toolsMap = new Map(createTools(api).map((t) => [t.name, t]))
    check(
      'host.apply 注册全部 13 个工具且含 3 个 v2 新工具',
      registeredTools.size === 13 &&
        toolsMap.has('paper_citations') &&
        toolsMap.has('paper_search_library') &&
        toolsMap.has('paper_citation_graph'),
    )

    // 10. 并发 library.search + library.reindex 稳定性 & 翻译完成回调触发 RAG 同步
    connection = { requestRejection: () => undefined }
    const [searchA, reindexRes, searchB] = await Promise.all([
      rpc('library.search', { query: 'test' }),
      rpc('library.reindex', {}),
      rpc('library.search', { query: 'test' }),
    ])
    check(
      '并发 library.search 与 library.reindex 无 SQLite 句柄冲突',
      typeof searchA?.total === 'number' && typeof reindexRes?.chunks === 'number' && typeof searchB?.total === 'number',
    )

    const { createTranslateJobManager } = await import('../lib/translate-jobs.js')
    let translatedPaperId = ''
    const mockAi = {
      translate: async function* () {
        yield { event: 'end', data: { ok: true, done: 1, failed: 0, model: 'mock' } }
      },
    }
    const tjMgr = createTranslateJobManager({
      ai: mockAi,
      store,
      onPaperTranslated: (pid) => { translatedPaperId = pid },
    })
    const syncPaper = await store.addPaper({ id: 'tr-rag-sync', title: 'Translate Sync Paper', storage: 'link', srcPath: '' })
    await store.writeDoc(syncPaper.meta.id, {
      version: 1,
      sections: [{ id: 's1', title: 'Intro', page: 1 }],
      paragraphs: [{ id: 'p1', order: 0, page: 1, section: 's1', kind: 'body', text: 'Original paragraph.', hash: 'h-sync-1' }],
    })
    const tj = await tjMgr.startJob({ id: syncPaper.meta.id })
    for await (const _frame of tjMgr.stream(tj.id)) { /* wait for done */ }
    await new Promise((r) => setTimeout(r, 30))
    check('翻译任务完成后触发 onPaperTranslated 自动同步 RAG 索引', translatedPaperId === syncPaper.meta.id)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rag.closeRagIndex()
    await store.closeDb().catch(() => {})
    if (ownTmp) await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
  }

  console.log(`\n结果：${pass} PASS / ${skipCount} SKIP / ${fail} FAIL`)
  if (fail > 0) process.exitCode = 1
}

main().catch((err) => {
  console.error('v2 接线测试异常：', err)
  process.exitCode = 1
})
