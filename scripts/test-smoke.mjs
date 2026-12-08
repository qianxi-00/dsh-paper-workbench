#!/usr/bin/env node
// Exercise the real smoke CLI against synthetic loopback HTTP responses, never DSH data.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-test-smoke-'))
const paper = { id: 'smoke-fixture', pageCount: 2 }
const key = '0123456789abcdef'
let pass = 0
let fail = 0

async function smoke(scenario) {
  let removed = false
  let conversation = null
  const entries = {}
  const health = { plugin: 'dsh-paper-workbench', phase: 'fixture', pdf: { ok: true, python: 'synthetic' }, vault: { ok: false, error: '合成夹具未配置知识库' }, ai: { adhoc: true }, db: { engine: 'fixture' }, session: { available: false } }
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const args = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}
    const route = new URL(req.url, 'http://127.0.0.1').pathname.split('/').at(-1)
    const json = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (route === scenario.method && scenario.malformed) {
      res.writeHead(scenario.status, { 'Content-Type': 'application/json' })
      return res.end('{broken JSON')
    }
    if (route === scenario.method && scenario.businessError) return json({ ok: false, error: '合成业务错误' }, scenario.status)
    if (route === 'page') return res.end(Buffer.from([137, 80, 78, 71]))
    if (route === 'raw') return res.end('%PDF-1.7 synthetic')
    if (route === 'cancel') return json({ ok: false, error: '没有进行中的请求' })
    if (route === 'translate' || route === 'chat') {
      const events = [{ event: 'start', data: {} }]
      if (route === 'chat') {
        events.push({ event: 'delta', data: { text: '合成回答' } }, { event: 'done', data: { text: '合成回答' } })
      } else {
        const selection = Boolean(args.text)
        if (!selection) entries[key] = { text: '合成译文' }
        events.push({ event: 'done', data: { key: selection ? 'selection' : key, text: '合成译文' } })
      }
      events.push({ event: 'end', data: { ok: true } })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      return res.end(events.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''))
    }
    let value
    switch (route) {
      case 'health': value = health; break
      case 'library.importPath': value = { meta: paper }; break
      case 'library.list': value = { items: removed ? [] : [paper] }; break
      case 'library.get': value = { meta: paper }; break
      case 'library.remove': removed = true; value = {}; break
      case 'pdf.text': value = { pages: [{ blocks: [{ x: 0, x2: 10, size: 10 }] }] }; break
      case 'pdf.search': value = { hits: [{ page: 1 }] }; break
      case 'notes.save': value = {}; break
      case 'notes.get': value = { highlights: [{ text: '冒烟测试高亮' }] }; break
      case 'search.online': value = { items: [{ title: 'synthetic prompt tuning' }] }; break
      case 'vault.status': value = health.vault; break
      case 'doc.get': value = { doc: { sections: [{ id: 'intro' }], paragraphs: [{ hash: key, kind: 'body', section: 'intro' }], source: 'fixture' } }; break
      case 'ai.models': value = { providers: [], models: [], ready: false, reason: '合成服务' }; break
      case 'ai.settings.get': value = { config: { ai: {} } }; break
      case 'trans.get': value = { entries }; break
      case 'trans.clear': for (const k of args.keys) delete entries[k]; value = {}; break
      case 'ui.set': value = { ok: true, state: args.state }; break
      case 'ui.get': value = { state: { paperId: paper.id, page: 2 } }; break
      case 'chat.get': value = { messages: [] }; break
      case 'search.doc': value = { hits: [{ key, before: '', after: '' }] }; break
      case 'figures.list': value = { figures: [] }; break
      case 'logs.list': value = { events: [{ message: 'synthetic translation' }] }; break
      case 'review.run': value = { review: { issues: [], stats: {} } }; break
      case 'trash.list': value = { items: [] }; break
      case 'session.status': value = { available: false }; break
      case 'conv.list': value = { items: conversation ? [conversation] : [] }; break
      case 'conv.create': conversation = { id: 'fixture-conv', sessionId: 'pb-conv-fixture-conv', ...args }; value = conversation; break
      case 'conv.update': conversation = { ...conversation, ...args }; value = conversation; break
      case 'conv.attach': value = { attachment: { name: args.name, path: 'synthetic/smoke.txt', size: 16 } }; break
      case 'conv.detach': value = { conversation: { ...conversation, attachments: [] } }; break
      case 'conv.remove': conversation = null; value = {}; break
      default: return json({ ok: false, error: `Unexpected fixture route: ${route}` }, 404)
    }
    json({ ok: true, value }, route === scenario.method ? scenario.status : 200)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const dataDir = path.join(temp, scenario.name)
    const child = spawn(process.execPath, ['scripts/smoke.mjs', `http://127.0.0.1:${server.address().port}`], {
      cwd: root, windowsHide: true,
      env: { ...process.env, DSH_PAPER_WORKBENCH_DATA: dataDir, PYTHONUTF8: '1', PB_FORCE_SYNTH_SAMPLE: '1', PADDLE_OCR_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk })
    const timer = setTimeout(() => child.kill(), 90000)
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) }).finally(() => clearTimeout(timer))
    return { code, output }
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

try {
  for (const scenario of [
    { name: '200-success', status: 200, exit: 0 },
    { name: '201-success', status: 201, exit: 0 },
    { name: '299-success', status: 299, exit: 0 },
    { name: '302-success-envelope', status: 302, exit: 1 },
    { name: '400-success-envelope', status: 400, exit: 1 },
    { name: '503-success-envelope', status: 503, exit: 1 },
    { name: 'later-rpc-503', method: 'library.list', status: 503, exit: 1 },
    { name: 'business-error', status: 200, businessError: true, exit: 1 },
    { name: 'malformed-json', status: 200, malformed: true, exit: 1 },
    { name: '503-malformed-json', status: 503, malformed: true, exit: 1 },
  ]) {
    scenario.method ||= 'health'
    const result = await smoke(scenario)
    try {
      assert.equal(result.code, scenario.exit, result.output)
      if (scenario.exit === 0) assert.match(result.output, /结果：PASS [1-9]\d* \/ FAIL 0/)
      else if (scenario.status >= 300) assert.match(result.output, new RegExp(`${scenario.method}.*HTTP ${scenario.status}`))
      else if (scenario.businessError) assert.match(result.output, /health.*合成业务错误/)
      else assert.match(result.output, /JSON|SyntaxError/)
      pass++
      console.log(`PASS ${scenario.name}: exit ${result.code}; ${result.output.match(/结果：[^\r\n]+|冒烟测试异常：[^\r\n]+/)?.[0]}`)
    } catch (error) {
      fail++
      console.error(`FAIL ${scenario.name}: ${error.message}`)
    }
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
console.log(`smoke HTTP regression: ${pass} PASS / ${fail} FAIL`)
if (fail) process.exitCode = 1
