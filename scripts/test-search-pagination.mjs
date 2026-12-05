import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const TMP_DATA_DIR = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-test-search-pagination-'))
process.env.DSH_PAPER_WORKBENCH_DATA = TMP_DATA_DIR

const arxiv = await import('../lib/arxiv.js')

const atom = (ids) => `<feed>${ids.map((id) => `<entry><id>https://arxiv.org/abs/${id}</id><updated>2026-11-18T00:00:00Z</updated><published>2026-11-17T00:00:00Z</published><title>Paper ${id}</title><summary>Abstract ${id}</summary></entry>`).join('')}</feed>`

// Four distinct upstream results must remain reachable even with a one-item budget.
async function collectSearch({ limit, source = 'both', arxivIds, works }) {
  const calls = [], pages = [], items = []
  let cursor
  for (let step = 0; step < 20; step += 1) {
    const page = await arxiv.searchOnlinePage({ query: 'budget fixture', source, limit, cursor, fetchImpl: async (raw) => {
      const url = new URL(raw)
      if (url.hostname === 'export.arxiv.org') {
        const offset = Number(url.searchParams.get('start'))
        const size = Number(url.searchParams.get('max_results'))
        calls.push(['arxiv', offset, size])
        return new Response(atom(arxivIds.slice(offset, offset + size)))
      }
      assert.equal(url.hostname, 'api.openalex.org')
      const position = Number(url.searchParams.get('page'))
      const size = Number(url.searchParams.get('per-page'))
      calls.push(['openalex', position, size])
      return new Response(JSON.stringify({ meta: { count: works.length }, results: works.slice((position - 1) * size, position * size) }))
    } })
    assert.ok(page.items.length <= limit, 'each public page must respect its requested budget')
    assert.deepEqual(page.partialErrors, [])
    items.push(...page.items)
    pages.push(page)
    cursor = page.nextCursor
    if (!page.hasMore) {
      assert.equal(cursor, null)
      return { calls, pages, items }
    }
    assert.equal(typeof cursor, 'string')
  }
  assert.fail('finite upstream fixtures must terminate')
}
const budgetArxiv = ['2611.50001', '2611.50002']
const budgetWorks = [
  { id: 'https://openalex.org/W950001', title: 'OpenAlex budget A', publication_date: '2026-11-16' },
  { id: 'https://openalex.org/W950002', title: 'OpenAlex budget B', publication_date: '2026-11-16' },
]
const smallBudget = await collectSearch({ limit: 1, arxivIds: budgetArxiv, works: budgetWorks })
assert.deepEqual(smallBudget.items.map(item => item.arxivId || item.id).sort(), ['2611.50001', '2611.50002', 'W950001', 'W950002'], 'pagination must return all four distinct results before exhaustion')
assert.deepEqual(smallBudget.calls, [['arxiv', 0, 1], ['openalex', 1, 1], ['arxiv', 1, 1], ['openalex', 2, 1], ['arxiv', 2, 1]], 'one-item pages must rotate without starving either source')
assert.deepEqual(await fsp.readdir(TMP_DATA_DIR), [], 'unimported search results must not be persisted')
console.log('PASS searchOnlinePage limit=1 returns all four unique results and terminates')

for (const limit of [2, 3, 4, 5]) {
  const result = await collectSearch({ limit, arxivIds: budgetArxiv, works: budgetWorks })
  assert.deepEqual(result.items.map(item => item.arxivId || item.id).sort(), ['2611.50001', '2611.50002', 'W950001', 'W950002'], `limit=${limit} must not skip results`)
  console.log(`PASS searchOnlinePage limit=${limit} returns all four unique results and terminates`)
}
for (const [arxivIds, works, expected] of [
  [[], budgetWorks, ['W950001', 'W950002']],
  [budgetArxiv, [], ['2611.50001', '2611.50002']],
]) {
  const result = await collectSearch({ limit: 1, arxivIds, works })
  assert.deepEqual(result.items.map(item => item.arxivId || item.id).sort(), expected, 'an exhausted source must not starve the remaining source')
}
for (const [source, expected] of [['arxiv', ['2611.50001', '2611.50002']], ['openalex', ['W950001', 'W950002']]]) {
  const result = await collectSearch({ source, limit: 1, arxivIds: budgetArxiv, works: budgetWorks })
  assert.deepEqual(result.items.map(item => item.arxivId || item.id).sort(), expected)
  assert.ok(result.calls.every(call => call[0] === source), 'single-source search must only request that source')
}
const duplicateWorks = [{ ...budgetWorks[0], title: 'Paper 2611.50001', doi: 'https://doi.org/10.1234/budget' }, budgetWorks[1]]
for (const limit of [1, 4]) {
  const result = await collectSearch({ limit, arxivIds: budgetArxiv, works: duplicateWorks })
  assert.deepEqual([...new Set(result.items.map(item => item.title))].sort(), ['OpenAlex budget B', 'Paper 2611.50001', 'Paper 2611.50002'], 'cross-source duplicates must not hide unique results')
  if (limit === 4) {
    assert.equal(result.items.length, 3)
    const merged = result.items.find(item => item.arxivId === '2611.50001')
    assert.deepEqual([...merged.sources].sort(), ['arxiv', 'openalex'])
    assert.equal(merged.doi, '10.1234/budget')
  }
}
console.log('PASS searchOnlinePage exhausted sources, single-source and cross-source duplicate controls')

// A failed one-item turn must leave its upstream position available after the other source's turn.
for (const failedSource of ['arxiv', 'openalex']) {
  let fail = true, cursor
  const calls = [], returned = [], errors = []
  const options = { query: 'one item retry', source: 'both', limit: 1, fetchImpl: async (raw) => {
    const url = new URL(raw)
    const provider = url.hostname === 'export.arxiv.org' ? 'arxiv' : 'openalex'
    const position = Number(url.searchParams.get(provider === 'arxiv' ? 'start' : 'page'))
    calls.push([provider, position])
    if (provider === failedSource && fail) return new Response('fixture unavailable', { status: 400 })
    return provider === 'arxiv'
      ? new Response(atom(position === 0 ? ['2611.50003'] : []))
      : new Response(JSON.stringify({ meta: { count: 1 }, results: budgetWorks.slice(0, 1) }))
  } }
  for (let step = 0; step < 8; step += 1) {
    const page = await arxiv.searchOnlinePage({ ...options, cursor })
    assert.ok(page.items.length <= 1)
    errors.push(...page.partialErrors)
    returned.push(...page.items.map(item => item.arxivId || item.id))
    cursor = page.nextCursor
    if (page.partialErrors.length) {
      assert.equal(page.partialErrors[0].source, failedSource)
      assert.equal(page.warnings.length, 1)
      assert.equal(page.hasMore, true)
      fail = false
    }
    if (!page.hasMore) break
  }
  assert.equal(cursor, null, 'recovery must eventually exhaust both sources')
  assert.equal(errors.length, 1)
  assert.deepEqual(returned.sort(), ['2611.50003', 'W950001'])
  assert.deepEqual(calls.filter(call => call[0] === failedSource).slice(0, 2).map(call => call[1]), failedSource === 'arxiv' ? [0, 0] : [1, 1], 'failed source must retry its unchanged position')
}
const oneCursor = smallBudget.pages[0].nextCursor
const noFetch = async () => assert.fail('invalid cursors must be rejected before upstream requests')
for (const patch of [{ query: 'other' }, { source: 'arxiv' }, { limit: 2 }]) {
  await assert.rejects(arxiv.searchOnlinePage({ query: 'budget fixture', source: 'both', limit: 1, cursor: oneCursor, fetchImpl: noFetch, ...patch }), /游标与当前查询/)
}
for (const nextProvider of [-1, 2, 0.5, '1', null]) {
  const state = JSON.parse(Buffer.from(oneCursor.slice(3), 'base64url'))
  state.nextProvider = nextProvider
  await assert.rejects(arxiv.searchOnlinePage({ query: 'budget fixture', source: 'both', limit: 1, cursor: 'v1.' + Buffer.from(JSON.stringify(state)).toString('base64url'), fetchImpl: noFetch }), /游标来源队列无效/)
}
assert.deepEqual(await fsp.readdir(TMP_DATA_DIR), [], 'pagination must not persist unimported results or cursor caches')
console.log('PASS searchOnlinePage limit=1 partialErrors recovery and cursor identity/bounds')

assert.equal(typeof arxiv.searchOnlinePage, 'function', 'searchOnlinePage must be exported')

const requests = []
const fetchImpl = async (url) => {
  const parsed = new URL(url)
  requests.push(parsed)
  const start = Number(parsed.searchParams.get('start') || 0)
  return new Response(atom(start === 0 ? ['2611.10001', '2611.10002'] : ['2611.10003']), { status: 200 })
}

const first = await arxiv.searchOnlinePage({ query: '  tool   use ', source: 'arxiv', limit: 2, fetchImpl })
assert.equal(requests[0].searchParams.get('start'), '0')
assert.equal(requests[0].searchParams.get('max_results'), '2')
assert.equal(first.items.length, 2)
assert.equal(first.hasMore, true)
assert.equal(typeof first.nextCursor, 'string')
assert.deepEqual(first.warnings, [])
assert.deepEqual(first.partialErrors, [])

const second = await arxiv.searchOnlinePage({ query: 'tool use', source: 'arxiv', limit: 2, cursor: first.nextCursor, fetchImpl })
assert.equal(requests[1].searchParams.get('start'), '2')
assert.equal(second.items.length, 1)
assert.equal(second.hasMore, false)
assert.equal(second.nextCursor, null)

console.log('PASS searchOnlinePage arXiv start/max_results cursor pagination')

const openAlexRequests = []
const openAlex = await arxiv.searchOnlinePage({
  query: 'retrieval', source: 'openalex', limit: 2,
  fetchImpl: async (url) => {
    const parsed = new URL(url)
    openAlexRequests.push(parsed)
    const page = Number(parsed.searchParams.get('page'))
    return new Response(JSON.stringify({ meta: { count: 3 }, results: [
      { id: `https://openalex.org/W${page}01`, title: `Retrieval ${page} A`, publication_year: 2026 },
      ...(page === 1 ? [{ id: 'https://openalex.org/W102', title: 'Retrieval 1 B', publication_year: 2026 }] : []),
    ] }), { status: 200 })
  },
})
assert.equal(openAlexRequests[0].searchParams.get('per-page'), '2')
assert.equal(openAlexRequests[0].searchParams.get('page'), '1')
assert.equal(openAlex.hasMore, true)
const openAlexNext = await arxiv.searchOnlinePage({
  query: 'retrieval', source: 'openalex', limit: 2, cursor: openAlex.nextCursor,
  fetchImpl: async (url) => {
    const parsed = new URL(url)
    openAlexRequests.push(parsed)
    return new Response(JSON.stringify({ meta: { count: 3 }, results: [
      { id: 'https://openalex.org/W201', title: 'Retrieval 2 A', publication_year: 2026 },
    ] }), { status: 200 })
  },
})
assert.equal(openAlexRequests[1].searchParams.get('page'), '2')
assert.equal(openAlexNext.hasMore, false)

const bothRequests = []
const both = await arxiv.searchOnlinePage({ query: 'balanced results', source: 'both', limit: 4, fetchImpl: async (url) => {
  const parsed = new URL(url)
  bothRequests.push(parsed)
  if (parsed.hostname === 'export.arxiv.org') return new Response(atom(['2611.10011', '2611.10012']), { status: 200 })
  return new Response(JSON.stringify({ results: [
    { id: 'https://openalex.org/W110', title: 'OpenAlex A', publication_year: 2026 },
    { id: 'https://openalex.org/W111', title: 'OpenAlex B', publication_year: 2026 },
  ] }), { status: 200 })
} })
assert.equal(both.items.length, 4)
assert.deepEqual(bothRequests.map((url) => url.searchParams.get('max_results') || url.searchParams.get('per-page')).sort(), ['2', '2'])
assert.equal(both.hasMore, true)

let openAlexFail = true
const retryRequests = []
const partial = await arxiv.searchOnlinePage({ query: 'retry page', source: 'both', limit: 4, fetchImpl: async (url) => {
  const parsed = new URL(url)
  retryRequests.push(parsed)
  if (parsed.hostname === 'export.arxiv.org') return new Response(atom(['2611.10021', '2611.10022']), { status: 200 })
  if (openAlexFail) return new Response('limited', { status: 429 })
  return new Response(JSON.stringify({ results: [{ id: 'https://openalex.org/W120', title: 'OpenAlex retry', publication_year: 2026 }] }), { status: 200 })
} })
assert.equal(partial.items.length, 2)
assert.equal(partial.partialErrors.length, 1)
assert.equal(partial.hasMore, true)
openAlexFail = false
const retried = await arxiv.searchOnlinePage({ query: 'retry page', source: 'both', limit: 4, cursor: partial.nextCursor, fetchImpl: async (url) => {
  const parsed = new URL(url)
  retryRequests.push(parsed)
  if (parsed.hostname === 'export.arxiv.org') return new Response(atom(['2611.10023']), { status: 200 })
  return new Response(JSON.stringify({ results: [{ id: 'https://openalex.org/W120', title: 'OpenAlex retry', publication_year: 2026 }] }), { status: 200 })
} })
const retriedOpenAlexPages = retryRequests.filter(url => url.hostname === 'api.openalex.org').map(url => url.searchParams.get('page'))
assert.deepEqual(retriedOpenAlexPages, ['1', '1', '1', '1'], 'exhausted retries and the next cursor must keep the failed provider position')
assert.equal(retried.items.length, 2)

await assert.rejects(arxiv.searchOnlinePage({ query: 'x', source: 'typo', fetchImpl }), /不支持的数据源/)
await assert.rejects(arxiv.searchOnlinePage({ query: 'x', source: '', fetchImpl }), /不支持的数据源/)
await assert.rejects(arxiv.searchOnlinePage({ query: 'different', source: 'arxiv', limit: 2, cursor: first.nextCursor, fetchImpl }), /游标与当前查询/)
await assert.rejects(arxiv.searchOnlinePage({ query: 'tool use', source: 'arxiv', limit: 1, cursor: first.nextCursor, fetchImpl }), /游标与当前查询/)
await assert.rejects(arxiv.searchOnlinePage({ query: 'tool use', source: 'arxiv', cursor: 'v2.invalid', fetchImpl }), /游标无效或超出长度限制/)
await assert.rejects(arxiv.searchOnlinePage({ query: 'tool use', source: 'arxiv', cursor: 'v1.' + 'a'.repeat(16384), fetchImpl }), /游标无效或超出长度限制/)

const credentialError = await arxiv.searchOnlinePage({ query: 'credential redaction', source: 'arxiv', fetchImpl: async () => {
  throw new Error('request failed https://test-user@example.invalid/path')
} })
assert.ok(credentialError.partialErrors[0].message.includes('[redacted]'))
assert.ok(!credentialError.partialErrors[0].message.includes('test-user'))

assert.equal(typeof arxiv.fetchTopicFeedPage, 'function', 'fetchTopicFeedPage must be exported')
const feedRequests = []
const firstFeed = await arxiv.fetchTopicFeedPage({ category: 'cs.CL', source: 'arxiv', limit: 2, now: Date.UTC(2026, 10, 18), fetchImpl: async (url) => {
  const parsed = new URL(url)
  feedRequests.push(parsed)
  const start = Number(parsed.searchParams.get('start'))
  return new Response(atom(start === 0 ? ['2611.10101', '2611.10102'] : ['2611.10103']), { status: 200 })
} })
assert.equal(firstFeed.items.length, 2)
assert.equal(firstFeed.hasMore, true)
assert.equal(feedRequests[0].searchParams.get('start'), '0')
const nextFeed = await arxiv.fetchTopicFeedPage({ category: 'cs.CL', source: 'arxiv', limit: 2, cursor: firstFeed.nextCursor, fetchImpl: async (url) => {
  const parsed = new URL(url)
  feedRequests.push(parsed)
  return new Response(atom(['2611.10103']), { status: 200 })
} })
assert.equal(feedRequests[1].searchParams.get('start'), '2')
assert.equal(nextFeed.items.length, 1)
assert.equal(nextFeed.hasMore, false)
await assert.rejects(arxiv.fetchTopicFeedPage({ category: 'cs.CV', source: 'arxiv', limit: 2, cursor: firstFeed.nextCursor, fetchImpl }), /游标与当前主题/)
await assert.rejects(arxiv.fetchTopicFeedPage({ category: 'cs.CL', source: '', fetchImpl }), /不支持的数据源/)

let feedFailOnce = true
const feedRetryRequests = []
const feedPartial = await arxiv.fetchTopicFeedPage({ category: 'cs.CL', source: 'both', limit: 2, fetchImpl: async (url) => {
  const parsed = new URL(url)
  feedRetryRequests.push(parsed)
  if (parsed.hostname === 'export.arxiv.org') return new Response(atom(['2611.10201']), { status: 200 })
  if (feedFailOnce) return new Response('limited', { status: 429 })
  return new Response(JSON.stringify({ meta: { count: 2 }, results: [{ id: 'https://openalex.org/W220', title: 'OpenAlex feed retry', publication_year: 2026 }] }), { status: 200 })
} })
assert.equal(feedPartial.items.length, 1)
assert.equal(feedPartial.partialErrors.length, 1)
assert.equal(feedPartial.warnings.length, 1)
assert.equal(feedPartial.hasMore, true)
feedFailOnce = false
const feedRetried = await arxiv.fetchTopicFeedPage({ category: 'cs.CL', source: 'both', limit: 2, cursor: feedPartial.nextCursor, fetchImpl: async (url) => {
  const parsed = new URL(url)
  feedRetryRequests.push(parsed)
  if (parsed.hostname === 'export.arxiv.org') return new Response(atom(['2611.10202']), { status: 200 })
  return new Response(JSON.stringify({ meta: { count: 2 }, results: [{ id: 'https://openalex.org/W220', title: 'OpenAlex feed retry', publication_year: 2026 }] }), { status: 200 })
} })
// 429 现在会退避重试，同一个失败请求可能出现多次，所以按源过滤而不是按固定下标断言。
const feedOpenAlexPages = feedRetryRequests
  .filter((request) => request.hostname === 'api.openalex.org')
  .map((request) => request.searchParams.get('page'))
const feedArxivStarts = feedRetryRequests
  .filter((request) => request.hostname === 'export.arxiv.org')
  .map((request) => request.searchParams.get('start'))
assert.ok(feedOpenAlexPages.length > 0 && feedOpenAlexPages.every((page) => page === '1'), 'failed Feed source position must remain unchanged')
assert.equal(feedArxivStarts.at(-1), '1', 'successful Feed source position must advance')
assert.equal(feedRetried.partialErrors.length, 0)

const rotatingCalls = []
const rotatingFeed = { category: 'cs.CL', source: 'both', limit: 1, fetchImpl: async (url) => {
  const parsed = new URL(url)
  if (parsed.hostname === 'export.arxiv.org') {
    const start = Number(parsed.searchParams.get('start'))
    rotatingCalls.push(['arxiv', start])
    return new Response(atom(start >= 2 ? [] : ['2611.1030' + (start + 1)]))
  }
  const page = Number(parsed.searchParams.get('page'))
  rotatingCalls.push(['openalex', page])
  return new Response(JSON.stringify({ meta: { count: 2 }, results: [{
    id: 'https://openalex.org/W330' + page, title: 'Rotating feed ' + page, publication_year: 2026,
  }] }))
} }
let rotatingCursor
const rotatingItems = []
for (let i = 0; i < 5; i += 1) {
  const page = await arxiv.fetchTopicFeedPage({ ...rotatingFeed, cursor: rotatingCursor })
  rotatingItems.push(...page.items)
  rotatingCursor = page.nextCursor
}
assert.deepEqual(rotatingCalls, [['arxiv', 0], ['openalex', 1], ['arxiv', 1], ['openalex', 2], ['arxiv', 2]])
assert.equal(rotatingItems.length, 4)
assert.equal(rotatingCursor, null)

const abortController = new AbortController()
abortController.abort()
let abortedFetches = 0
const abortedSearch = await arxiv.searchOnlinePage({ query: 'cancel this', source: 'arxiv', limit: 2, signal: abortController.signal, fetchImpl: async () => {
  abortedFetches += 1
  return new Response(atom([]), { status: 200 })
} })
assert.equal(abortedFetches, 0)
assert.equal(abortedSearch.hasMore, true)
assert.equal(abortedSearch.partialErrors[0].message, '检索失败：请求已取消')

const openAlexBoundaryCursor = JSON.parse(Buffer.from(openAlex.nextCursor.slice(3), 'base64url').toString('utf8'))
openAlexBoundaryCursor.providers.openalex.position = 1000
const boundaryCursor = 'v1.' + Buffer.from(JSON.stringify(openAlexBoundaryCursor), 'utf8').toString('base64url')
const boundary = await arxiv.searchOnlinePage({ query: 'retrieval', source: 'openalex', limit: 2, cursor: boundaryCursor, fetchImpl: async (url) => {
  assert.equal(new URL(url).searchParams.get('page'), '1000')
  return new Response(JSON.stringify({ results: [
    { id: 'https://openalex.org/W9991', title: 'Boundary A', publication_year: 2026 },
    { id: 'https://openalex.org/W9992', title: 'Boundary B', publication_year: 2026 },
  ] }), { status: 200 })
} })
assert.equal(boundary.hasMore, false)
assert.match(boundary.warnings.join(' '), /10000 条/)

const recoveryStarts = []
const recovered = await arxiv.searchOnlinePage({ query: 'rate limit recovery', source: 'arxiv', limit: 1, fetchImpl: async () => {
  recoveryStarts.push(Date.now())
  if (recoveryStarts.length === 1) return new Response('limited', { status: 429, headers: { 'Retry-After': '0.01' } })
  return new Response(atom(['2611.10401']))
} })
assert.equal(recoveryStarts.length, 2, 'transient 429 should recover within the same search')
assert.ok(recoveryStarts[1] - recoveryStarts[0] >= 3000, 'arXiv retries must retain the polite request interval')
assert.equal(recovered.items[0].arxivId, '2611.10401')
assert.deepEqual(recovered.partialErrors, [])

let invalidRequests = 0
const invalid = await arxiv.searchOnlinePage({ query: 'invalid request', source: 'openalex', fetchImpl: async () => {
  invalidRequests++
  return new Response('invalid', { status: 400 })
} })
assert.equal(invalidRequests, 1, 'permanent HTTP errors must not be retried')
assert.match(invalid.partialErrors[0].message, /HTTP 400/)

await fsp.rm(TMP_DATA_DIR, { recursive: true, force: true })
console.log('PASS searchOnlinePage / fetchTopicFeedPage provider and Feed pagination')
