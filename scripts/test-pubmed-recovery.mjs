import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { mock } from 'node:test'

// Exercise createApi -> search.online -> proxyFetch, replacing only the HTTPS transport.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-pubmed-recovery-'))
process.env.DSH_PAPER_WORKBENCH_DATA = root
const { createApi } = await import('../lib/index.js')
const { registerTools } = await import('../lib/tools.js')
const { setConfig } = await import('../lib/store.js')
await setConfig({ network: { mode: 'direct' } })
const api = createApi()
const registered = new Map()
registerTools({ tools: { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name) } } }, api)
const tool = registered.get('paper_search_online')
async function toolPage(request) {
  const result = await tool.execute(request)
  const rendered = tool.output.render(request, result)
  assert.equal(rendered[0].text, result.text)
  return { ...JSON.parse(rendered[0].text), isError: result.isError }
}
let reply
let calls = []
let passed = 0
let failed = 0
mock.method(https, 'request', (options, callback) => {
  const request = new EventEmitter()
  request.destroy = () => { request.destroyed = true }
  request.end = () => queueMicrotask(() => {
    try {
      const url = new URL('https://' + options.host + options.path)
      calls.push(url)
      const body = reply(url)
      const response = Readable.from([typeof body === 'string' ? body : JSON.stringify(body)])
      response.statusCode = 200
      response.headers = {}
      response.complete = true
      callback(response)
    } catch (error) { request.emit('error', error) }
  })
  return request
})
const args = { query: 'pubmed recovery topic', source: 'pubmed', limit: 2 }
const state = page => JSON.parse(Buffer.from(page.nextCursor.slice(3), 'base64url')).providers
const searchCalls = () => calls.filter(url => url.pathname.includes('esearch')).map(url => Number(url.searchParams.get('retstart')))
const ids = ['1', '2', '3', '4']
function pubmed(url, { fault = null, faultId = '2', total = 4, titleless = false } = {}) {
  if (url.pathname.includes('esearch')) {
    const start = Number(url.searchParams.get('retstart'))
    const size = Number(url.searchParams.get('retmax'))
    return { esearchresult: { count: String(total), idlist: ids.slice(start, Math.min(start + size, total)) } }
  }
  const requested = url.searchParams.get('id').split(',')
  return { result: { uids: requested, ...Object.fromEntries(requested.map(id => [id,
    id === faultId && fault ? fault : { title: titleless && id === '2' ? '' : 'PubMed paper ' + id },
  ])) } }
}
async function check(name, run) {
  calls = []
  try { await run(); passed++; console.log('PASS ' + name) }
  catch (error) { failed++; console.error('FAIL ' + name + '\n' + error.stack) }
}
function recoverable(page) {
  assert.equal(page.partialErrors.length, 1)
  assert.equal(page.partialErrors[0].source, 'pubmed')
  assert.ok(page.warnings.some(warning => warning.includes('PubMed')))
  assert.equal(page.hasMore, true)
  assert.equal(state(page).pubmed.position, 0)
  assert.equal(state(page).pubmed.done, false)
}
try {
  for (const key of ['ERROR', 'error']) await check('ESearch HTTP200 ' + key + ' retains position and recovers all records', async () => {
    reply = () => ({ esearchresult: { [key]: 'upstream query failed' } })
    const first = await api['search.online'](args)
    recoverable(first)
    assert.match(first.partialErrors[0].message, /upstream query failed/)
    assert.deepEqual(first.items, [])
    reply = url => pubmed(url)
    const second = await api['search.online']({ ...args, cursor: first.nextCursor })
    const last = await api['search.online']({ ...args, cursor: second.nextCursor })
    assert.deepEqual([...second.items, ...last.items].map(item => item.pmid), ids)
    assert.deepEqual(searchCalls(), [0, 0, 2])
    assert.equal(last.nextCursor, null)
  })
  for (const key of ['ERROR', 'error']) await check('ESummary UID ' + key + ' retries page atomically without duplicates or truncation', async () => {
    reply = url => pubmed(url, { fault: { [key]: 'summary unavailable' } })
    const first = await api['search.online'](args)
    recoverable(first)
    assert.deepEqual(first.items, [])
    const repeated = await api['search.online']({ ...args, cursor: first.nextCursor })
    recoverable(repeated)
    assert.equal(repeated.nextCursor, first.nextCursor)
    assert.deepEqual(repeated.items, [])
    reply = url => pubmed(url)
    const second = await api['search.online']({ ...args, cursor: repeated.nextCursor })
    const last = await api['search.online']({ ...args, cursor: second.nextCursor })
    assert.deepEqual([...second.items, ...last.items].map(item => item.pmid), ids)
    assert.deepEqual(searchCalls(), [0, 0, 0, 2])
    assert.equal(last.nextCursor, null)
  })
  await check('missing UID summary is recoverable, not successful empty data', async () => {
    reply = url => {
      const payload = pubmed(url)
      if (payload.result) delete payload.result['2']
      return payload
    }
    recoverable(await api['search.online'](args))
  })
  await check('later-page failure retains its offset without reissuing successful pages', async () => {
    reply = url => pubmed(url)
    const first = await api['search.online'](args)
    reply = url => pubmed(url, { fault: { error: 'retry later page' }, faultId: '3' })
    const broken = await api['search.online']({ ...args, cursor: first.nextCursor })
    assert.equal(state(broken).pubmed.position, 2)
    assert.equal(broken.partialErrors.length, 1)
    assert.deepEqual(broken.items, [])
    reply = url => pubmed(url)
    const last = await api['search.online']({ ...args, cursor: broken.nextCursor })
    assert.deepEqual([...first.items, ...last.items].map(item => item.pmid), ids)
    assert.deepEqual(searchCalls(), [0, 2, 2])
    assert.equal(last.nextCursor, null)
  })
  await check('legal empty and short terminal pages finish normally', async () => {
    for (const total of [0, 1, 3]) {
      reply = url => pubmed(url, { total })
      const first = await api['search.online'](args)
      const last = total > 2 ? await api['search.online']({ ...args, cursor: first.nextCursor }) : first
      assert.equal(last.nextCursor, null)
      assert.deepEqual(last.partialErrors, [])
      assert.deepEqual(last.warnings, [])
      assert.equal(first.items.length + (last === first ? 0 : last.items.length), total)
    }
  })
  await check('legal titleless summary does not truncate later pages', async () => {
    reply = url => pubmed(url, { titleless: true })
    const first = await api['search.online'](args)
    assert.deepEqual(first.partialErrors, [])
    assert.equal(first.items.length, 1)
    assert.equal(state(first).pubmed.position, 2)
    const last = await api['search.online']({ ...args, cursor: first.nextCursor })
    assert.deepEqual([...first.items, ...last.items].map(item => item.pmid), ['1', '3', '4'])
    assert.equal(last.nextCursor, null)
  })
  await check('recovery cursor remains bound to query, source and limit', async () => {
    reply = () => ({ esearchresult: { ERROR: 'retry' } })
    const first = await api['search.online'](args)
    recoverable(first)
    const before = calls.length
    for (const patch of [{ query: 'other' }, { source: 'all' }, { limit: 3 }]) {
      await assert.rejects(api['search.online']({ ...args, ...patch, cursor: first.nextCursor }), /游标/)
    }
    assert.equal(calls.length, before)
  })
  await check('all five sources advance independently while PubMed retries', async () => {
    let broken = true
    reply = url => {
      if (url.hostname === 'eutils.ncbi.nlm.nih.gov') return pubmed(url, { fault: broken ? { error: 'retry' } : null })
      if (url.hostname === 'export.arxiv.org') return '<feed xmlns="http://www.w3.org/2005/Atom"><totalResults>0</totalResults></feed>'
      if (url.hostname === 'api.openalex.org') return { meta: { count: 1 }, results: [{ id: 'https://openalex.org/W1', title: 'OpenAlex paper' }] }
      if (url.hostname === 'api.crossref.org') return { message: { 'total-results': 1, items: [{ DOI: '10.1234/one', title: ['Crossref paper'] }] } }
      if (url.hostname === 'api.semanticscholar.org') return { total: 1, data: [{ paperId: 's1', title: 'Semantic Scholar paper' }] }
      throw new Error('Unexpected provider ' + url)
    }
    const allArgs = { ...args, source: 'all', limit: 10 }
    const first = await api['search.online'](allArgs)
    recoverable(first)
    assert.equal(first.items.length, 3)
    for (const source of ['arxiv', 'openalex', 'crossref', 'semanticscholar']) assert.equal(state(first)[source].done, true)
    const before = calls.length
    broken = false
    const second = await api['search.online']({ ...allArgs, cursor: first.nextCursor })
    assert.ok(calls.slice(before).every(url => url.hostname === 'eutils.ncbi.nlm.nih.gov'))
    const last = await api['search.online']({ ...allArgs, cursor: second.nextCursor })
    const items = [...first.items, ...second.items, ...last.items]
    assert.equal(items.length, 7)
    assert.equal(new Set(items.map(item => item.id)).size, 7)
    assert.deepEqual(items.filter(item => item.source === 'pubmed').map(item => item.pmid), ids)
    assert.equal(last.nextCursor, null)
    assert.deepEqual(last.partialErrors, [])
  })
  for (const stage of ['search', 'summary']) await check('registered tool discloses complete ' + stage + ' failure, bounded retries and recovery', async () => {
    reply = stage === 'search'
      ? () => ({ esearchresult: { ERROR: 'tool upstream unavailable' } })
      : url => pubmed(url, { fault: { error: 'tool upstream unavailable' } })
    assert.equal(tool.parameters.properties.cursor.type, 'string')
    const first = await toolPage(args)
    recoverable(first)
    assert.equal(first.isError, true)
    assert.deepEqual(first.items, [])
    assert.match(first.warnings.join(' '), /tool upstream unavailable/)
    assert.match(first.partialErrors[0].message, /tool upstream unavailable/)
    const again = await toolPage({ ...args, cursor: first.nextCursor })
    assert.equal(again.isError, true)
    assert.equal(again.nextCursor, first.nextCursor)
    assert.equal(calls.length, stage === 'search' ? 2 : 4)
    reply = url => pubmed(url)
    const next = await toolPage({ ...args, cursor: again.nextCursor })
    const last = await toolPage({ ...args, cursor: next.nextCursor })
    assert.equal(next.isError, false)
    assert.equal(last.isError, false)
    assert.deepEqual([...next.items, ...last.items].map(item => item.title), ids.map(id => 'PubMed paper ' + id))
    assert.deepEqual(last.warnings, [])
    assert.deepEqual(last.partialErrors, [])
    assert.equal(last.hasMore, false)
    assert.equal(last.nextCursor, null)
    assert.deepEqual(searchCalls(), [0, 0, 0, 2])
  })
  await check('registered tool keeps successful source results during persistent partial failure', async () => {
    let broken = true
    reply = url => {
      if (url.hostname === 'eutils.ncbi.nlm.nih.gov') return pubmed(url, { fault: broken ? { error: 'partial tool failure' } : null })
      if (url.hostname === 'export.arxiv.org') return '<feed xmlns="http://www.w3.org/2005/Atom"><totalResults>0</totalResults></feed>'
      if (url.hostname === 'api.openalex.org') return { meta: { count: 0 }, results: [] }
      if (url.hostname === 'api.crossref.org') return { message: { 'total-results': 1, items: [{ DOI: '10.1234/tool', title: ['Tool Crossref paper'] }] } }
      if (url.hostname === 'api.semanticscholar.org') return { total: 0, data: [] }
      throw new Error('Unexpected provider ' + url)
    }
    const request = { ...args, source: 'all', limit: 10 }
    const first = await toolPage(request)
    recoverable(first)
    assert.equal(first.isError, false)
    assert.deepEqual(first.items.map(item => item.title), ['Tool Crossref paper'])
    assert.match(first.warnings.join(' '), /partial tool failure/)
    for (const source of ['arxiv', 'openalex', 'crossref', 'semanticscholar']) assert.equal(state(first)[source].done, true)
    const before = calls.length
    const again = await toolPage({ ...request, cursor: first.nextCursor })
    assert.equal(again.nextCursor, first.nextCursor)
    assert.equal(again.partialErrors[0].source, 'pubmed')
    assert.deepEqual(again.items, [])
    assert.equal(calls.length - before, 2)
    broken = false
    const next = await toolPage({ ...request, cursor: again.nextCursor })
    const last = await toolPage({ ...request, cursor: next.nextCursor })
    const titles = [...first.items, ...next.items, ...last.items].map(item => item.title)
    assert.equal(titles.length, 5)
    assert.equal(new Set(titles).size, 5)
    assert.equal(last.nextCursor, null)
    assert.deepEqual(last.partialErrors, [])
    assert.ok(calls.slice(before).every(url => url.hostname === 'eutils.ncbi.nlm.nih.gov'))
  })
  await check('registered tool retries later pages without reissuing successful pages', async () => {
    reply = url => pubmed(url)
    const first = await toolPage(args)
    reply = url => pubmed(url, { fault: { error: 'later tool failure' }, faultId: '3' })
    const failed = await toolPage({ ...args, cursor: first.nextCursor })
    assert.equal(failed.isError, true)
    assert.equal(state(failed).pubmed.position, 2)
    assert.match(failed.warnings.join(' '), /later tool failure/)
    reply = url => pubmed(url)
    const last = await toolPage({ ...args, cursor: failed.nextCursor })
    assert.deepEqual([...first.items, ...last.items].map(item => item.title), ids.map(id => 'PubMed paper ' + id))
    assert.deepEqual(searchCalls(), [0, 2, 2])
    assert.equal(last.nextCursor, null)
  })
  await check('registered tool treats legal empty and short terminal pages as success', async () => {
    for (const total of [0, 1, 3]) {
      reply = url => pubmed(url, { total })
      const first = await toolPage(args)
      const last = total > 2 ? await toolPage({ ...args, cursor: first.nextCursor }) : first
      assert.equal(last.isError, false)
      assert.equal(last.hasMore, false)
      assert.equal(last.nextCursor, null)
      assert.deepEqual(last.warnings, [])
      assert.deepEqual(last.partialErrors, [])
      assert.equal(first.items.length + (last === first ? 0 : last.items.length), total)
    }
  })
  await check('registered tool preserves cursor validation before any request', async () => {
    reply = () => ({ esearchresult: { ERROR: 'retry tool' } })
    const first = await toolPage(args)
    const before = calls.length
    for (const patch of [{ query: 'other' }, { source: 'all' }, { limit: 3 }]) {
      const result = await tool.execute({ ...args, ...patch, cursor: first.nextCursor })
      assert.equal(result.isError, true)
      assert.match(tool.output.render({}, result)[0].text, /游标/)
    }
    assert.equal(calls.length, before)
  })
} finally {
  mock.restoreAll()
}
console.log(`SUMMARY: ${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1
