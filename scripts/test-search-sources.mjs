/**
 * 多学术索引源离线回归测试：
 * 覆盖 Crossref、PubMed、Semantic Scholar、中文学术（OpenAlex language:zh + Crossref + 知网直链）
 * 以及全源聚合（source='all'）的分页游标、单源限流/故障降级与去重合并。
 */
import assert from 'node:assert/strict'
import * as arxiv from '../lib/arxiv.js'

let passed = 0
let failed = 0

async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log('PASS  ' + name)
  } catch (err) {
    failed += 1
    console.log('FAIL  ' + name + ' -> ' + (err && err.stack ? err.stack : String(err)))
  }
}

const ARXIV_XML = `<feed><entry><id>https://arxiv.org/abs/2612.00001</id><updated>2026-12-01T00:00:00Z</updated><published>2026-12-01T00:00:00Z</published><title>ArXiv Paper One</title><summary>ArXiv abstract</summary><author><name>Alice Zhang</name></author></entry></feed>`

const OPENALEX_EN = {
  meta: { count: 1 },
  results: [
    {
      id: 'https://openalex.org/W10001',
      title: 'OpenAlex Paper Two',
      publication_year: 2025,
      publication_date: '2025-05-01',
      doi: 'https://doi.org/10.1000/oa.2',
      authorships: [{ author: { display_name: 'Bob Li' } }],
      primary_location: { source: { display_name: 'Nature' }, landing_page_url: 'https://example.org/oa2' },
    },
  ],
}

const OPENALEX_ZH = {
  meta: { count: 1 },
  results: [
    {
      id: 'https://openalex.org/W90001',
      title: '基于大语言模型的科研文献智能综述方法研究',
      publication_year: 2025,
      publication_date: '2025-08-12',
      doi: 'https://doi.org/10.13328/j.cnki.jos.007001',
      authorships: [{ author: { display_name: '张伟' } }, { author: { display_name: '李明' } }],
      primary_location: { source: { display_name: '软件学报' }, landing_page_url: 'https://doi.org/10.13328/j.cnki.jos.007001' },
    },
  ],
}

const CROSSREF_JSON = {
  status: 'ok',
  message: {
    'total-results': 2,
    items: [
      {
        DOI: '10.1145/3600001.3600002',
        title: ['Crossref Systems Paper'],
        author: [{ given: 'Carol', family: 'Wang' }],
        'published-print': { 'date-parts': [[2025, 6, 15]] },
        'container-title': ['SOSP 2025'],
        abstract: '<jats:p>A <jats:italic>fast</jats:italic> distributed index.</jats:p>',
        URL: 'https://doi.org/10.1145/3600001.3600002',
        link: [{ URL: 'http://example.org/cr-paper.pdf', 'content-type': 'application/pdf' }],
        'is-referenced-by-count': 42,
      },
      {
        DOI: '10.13328/j.cnki.jos.007002',
        title: ['面向中文学术论文的多模态检索增强框架'],
        author: [{ name: '王芳' }],
        issued: { 'date-parts': [[2026, 1]] },
        'container-title': ['计算机学报'],
        URL: 'https://doi.org/10.13328/j.cnki.jos.007002',
      },
    ],
  },
}

const PUBMED_ESEARCH = {
  esearchresult: { count: '1', retmax: '10', retstart: '0', idlist: ['39990001'] },
}

const PUBMED_ESUMMARY = {
  result: {
    uids: ['39990001'],
    '39990001': {
      uid: '39990001',
      title: 'CRISPR base editing for therapeutic applications.',
      authors: [{ name: 'Chen Y' }, { name: 'Lin H' }],
      pubdate: '2025 Mar 10',
      fulljournalname: 'Cell',
      articleids: [
        { idtype: 'pubmed', value: '39990001' },
        { idtype: 'doi', value: '10.1016/j.cell.2025.01.001' },
        { idtype: 'pmc', value: 'PMC11223344' },
      ],
    },
  },
}

const S2_JSON = {
  total: 1,
  data: [
    {
      paperId: 'abcdef123456',
      title: 'Semantic Scholar Vision Paper',
      authors: [{ name: 'Dana Wu' }],
      year: 2026,
      publicationDate: '2026-02-01',
      venue: 'CVPR',
      abstract: 'Unified vision backbone.',
      url: 'https://www.semanticscholar.org/paper/abcdef123456',
      externalIds: { DOI: '10.1109/cvpr.2026.0001', ArXiv: '2602.00011' },
      openAccessPdf: { url: 'http://arxiv.org/pdf/2602.00011.pdf' },
      citationCount: 18,
    },
  ],
}

function makeMockFetch({ failHosts = new Set(), s2Status = 200 } = {}) {
  return async (rawUrl) => {
    const u = new URL(String(rawUrl))
    if (failHosts.has(u.hostname)) {
      return new Response('rate limited', { status: 429 })
    }
    if (u.hostname === 'export.arxiv.org') {
      const start = Number(u.searchParams.get('start') || 0)
      return new Response(start === 0 ? ARXIV_XML : '<feed></feed>', { status: 200, headers: { 'content-type': 'application/atom+xml' } })
    }
    if (u.hostname === 'api.openalex.org') {
      const isZh = (u.searchParams.get('filter') || '').includes('language:zh')
      return new Response(JSON.stringify(isZh ? OPENALEX_ZH : OPENALEX_EN), { status: 200 })
    }
    if (u.hostname === 'api.crossref.org') {
      return new Response(JSON.stringify(CROSSREF_JSON), { status: 200 })
    }
    if (u.hostname === 'eutils.ncbi.nlm.nih.gov') {
      const body = u.pathname.includes('esearch') ? PUBMED_ESEARCH : PUBMED_ESUMMARY
      return new Response(JSON.stringify(body), { status: 200 })
    }
    if (u.hostname === 'api.semanticscholar.org') {
      if (s2Status !== 200) return new Response('Too Many Requests', { status: s2Status })
      return new Response(JSON.stringify(S2_JSON), { status: 200 })
    }
    throw new Error('Unexpected mock URL: ' + rawUrl)
  }
}

await check('parseCrossrefWorks & searchCrossref 解析 JATS 摘要、PDF 与中文 CNKI 链接', async () => {
  const res = await arxiv.searchCrossref({ query: 'distributed', limit: 5, includePageMetadata: true, fetchImpl: makeMockFetch() })
  assert.equal(res.source, 'crossref')
  assert.equal(res.totalCount, 2)
  assert.equal(res.items.length, 2)
  assert.equal(res.items[0].doi, '10.1145/3600001.3600002')
  assert.equal(res.items[0].abstract, 'A fast distributed index.')
  assert.equal(res.items[0].pdfUrl, 'https://example.org/cr-paper.pdf')
  assert.equal(res.items[0].citations, 42)
  assert.ok(res.items[1].cnkiUrl.startsWith('https://kns.cnki.net/kns8s/defaultresult/index?kw='))
})

await check('searchPubMed 两步 esearch+esummary 解析 PMCID 开放 PDF 与 DOI', async () => {
  const res = await arxiv.searchPubMed({ query: 'CRISPR', limit: 5, includePageMetadata: true, fetchImpl: makeMockFetch() })
  assert.equal(res.source, 'pubmed')
  assert.equal(res.totalCount, 1)
  assert.equal(res.items.length, 1)
  assert.equal(res.items[0].pmid, '39990001')
  assert.equal(res.items[0].doi, '10.1016/j.cell.2025.01.001')
  assert.equal(res.items[0].pdfUrl, 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11223344/pdf/')
  assert.equal(res.items[0].year, 2025)
})

await check('searchSemanticScholar 解析 openAccessPdf、引用数与 externalIds', async () => {
  const res = await arxiv.searchSemanticScholar({ query: 'vision', limit: 5, includePageMetadata: true, fetchImpl: makeMockFetch() })
  assert.equal(res.source, 'semanticscholar')
  assert.equal(res.totalCount, 1)
  assert.equal(res.items[0].arxivId, '2602.00011')
  assert.equal(res.items[0].pdfUrl, 'https://arxiv.org/pdf/2602.00011.pdf')
  assert.equal(res.items[0].citations, 18)
})

await check('searchOnlinePage source=cn 与别名 cnki 融合 OpenAlex 中文专库 + Crossref 并生成知网查全文直链', async () => {
  const res = await arxiv.searchOnlinePage({ query: '大语言模型', source: 'cnki', limit: 10, fetchImpl: makeMockFetch() })
  assert.ok(res.items.some((it) => it.source === 'cn' && it.title.includes('大语言模型') && it.cnkiUrl.includes('kns.cnki.net')))
  assert.ok(res.items.some((it) => it.source === 'crossref' && it.title.includes('中文学术论文') && it.cnkiUrl.includes('kns.cnki.net')))
  assert.equal(res.partialErrors.length, 0)
})

await check('searchOnlinePage source=all 聚合 5 源并在 Semantic Scholar 429 限流时优雅降级返回其余 4 源', async () => {
  const res = await arxiv.searchOnlinePage({
    query: 'transformer',
    source: 'all',
    limit: 20,
    fetchImpl: makeMockFetch({ s2Status: 429 }),
  })
  const sources = new Set(res.items.map((it) => it.source))
  assert.ok(sources.has('arxiv') && sources.has('openalex') && sources.has('crossref') && sources.has('pubmed'))
  assert.equal(res.partialErrors.length, 1)
  assert.equal(res.partialErrors[0].source, 'semanticscholar')
  assert.ok(res.warnings.some((w) => w.includes('Semantic Scholar')))
})

await check('searchOnlinePage source=all 在 limit=2 下轮转分页且游标校验正常', async () => {
  const seen = new Set()
  let cursor = null
  let pages = 0
  do {
    const page = await arxiv.searchOnlinePage({
      query: 'transformer',
      source: 'all',
      limit: 2,
      cursor,
      fetchImpl: makeMockFetch(),
    })
    for (const item of page.items) seen.add(item.title)
    cursor = page.nextCursor
    pages += 1
  } while (cursor && pages < 8)
  assert.ok(seen.size >= 5, 'limit=2 轮转应取回多源结果：' + [...seen].join(', '))
  assert.equal(cursor, null)
})

console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
