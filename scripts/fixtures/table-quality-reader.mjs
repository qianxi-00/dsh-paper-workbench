import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { attachTables, tableQuality } from '../../lib/layout.js'
import { buildTableModelFromHtml } from '../../lib/layout-table.js'
import { buildLayoutDoc } from '../../lib/doc.js'

// Reuse the existing platform-only DOM/transport fixture without editing the
// reader-bridge suite. The complete, unmodified reader application runs below.
async function readerFixture() {
  const scaffold = await readFile(new URL('../test-reader-bridge.mjs', import.meta.url), 'utf8')
  const start = scaffold.indexOf("const origin = 'http://paper.test'")
  const end = scaffold.indexOf('\nlet passed = 0', start)
  assert.ok(start >= 0 && end > start, 'reader platform fixture boundaries must exist')
  const source = await readFile(new URL('../../assets/app/app.js', import.meta.url), 'utf8')
  return vm.compileFunction(scaffold.slice(start, end) + '\nreturn fixture', ['assert', 'vm', 'source'])(assert, vm, source)
}

function html(rows, cols) {
  return '<table>' + Array.from({ length: rows }, (_, r) => '<tr>' +
    Array.from({ length: cols }, (_, c) => `<td>row${r + 1}-column${c + 1}</td>`).join('') +
    '</tr>').join('') + '</table>'
}

export async function runTableQualityReader() {
  let passed = 0, failed = 0, fixtureErrors = 0, scenarios = 0
  const check = (name, fn) => {
    try { fn(); passed++ }
    catch (error) { failed++; console.error('FAIL  table quality: ' + name + '\n' + error.message) }
  }
  const fixture = await readerFixture()
  const cases = [
    { name: '401x2', html: html(401, 2), issues: ['行数超过上限（401 > 400）'], rows: 400, cols: 2 },
    { name: '2x41', html: html(2, 41), issues: ['列数超过上限（41 > 40）'], rows: 2, cols: 40 },
    { name: '401x41', html: html(401, 41), issues: ['行数超过上限（401 > 400）', '列数超过上限（41 > 40）'], rows: 400, cols: 40 },
    { name: '400x2', html: html(400, 2), accepted: true, rows: 400, cols: 2, last: 'row400-column2' },
    { name: '2x40', html: html(2, 40), accepted: true, rows: 2, cols: 40, last: 'row2-column40' },
    { name: 'ordinary', html: html(2, 2), accepted: true, rows: 2, cols: 2, last: 'row2-column2' },
    { name: 'spans and headers', accepted: true, rows: 3, cols: 4,
      html: '<table><tr><th>A</th><th>B</th><th>C</th><th>D</th></tr>' +
        '<tr><td rowspan="2">R</td><td colspan="2">S</td><td>4</td></tr>' +
        '<tr><td>x</td><td>y</td><td>z</td></tr></table>' },
    { name: 'single row', html: html(1, 2), issues: ['行数不足'] },
    { name: 'single column', html: html(2, 1), issues: ['列数不足'] },
    { name: 'long cell', html: '<table><tr><td>' + 'x'.repeat(500) + '</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>', issues: ['整段文字'] },
    { name: 'crowded numbers', html: '<table><tr><td>1 2 3</td><td>4 5 6</td></tr><tr><td>a</td><td>b</td></tr></table>', issues: ['数字太挤'] },
    { name: 'empty table', html: '<table></table>' },
    { name: 'no table', html: '<div>original evidence</div>' },
    { name: 'PDF priority over rejected HTML', html: html(401, 2), accepted: true, pdfRows: [['A', 'B'], ['C', 'D']], rows: 2, cols: 2, last: 'D' },
  ]
  for (const scenario of cases) {
    scenarios++
    try {
      const plain = 'Original plain fallback for ' + scenario.name
      const block = { order: 0, blockId: 'synthetic-table', kind: 'table', label: 'table', page: 1,
        bbox: { x: 10, y: 20, width: 500, height: 700 }, figureIndex: 0, text: plain, html: scenario.html }
      const warnings = [], calls = []
      const pdf = { async callTool(command, args) {
        calls.push({ command, args })
        return { tables: scenario.pdfRows ? [{ bbox: [10, 20, 510, 720], rows: scenario.pdfRows, headerRows: 1 }] : [] }
      } }
      const builder = buildTableModelFromHtml(block.html)
      if (scenario.rows && !scenario.pdfRows) check(scenario.name + ' bounded builder', () => {
        assert.equal(builder.rows.length, scenario.rows); assert.equal(builder.cols, scenario.cols)
        assert.equal(builder.quality.ok, !!scenario.accepted)
        for (const reason of scenario.issues || []) assert.ok(builder.quality.issues.includes(reason))
      })
      const attached = await attachTables([block], { pdf, pdfPath: 'synthetic.pdf', warnings })
      check(scenario.name + ' original PDF boundary', () => assert.deepEqual(calls, [{ command: 'tables', args: { path: 'synthetic.pdf', page: 1 } }]))
      check(scenario.name + ' attachment gate', () => assert.equal(attached, scenario.accepted ? 1 : 0))
      check(scenario.name + ' block publication', () => assert.equal(!!block.table, !!scenario.accepted))
      check(scenario.name + ' source evidence retained', () => { assert.equal(block.html, scenario.html); assert.equal(block.text, plain) })
      check(scenario.name + ' specific warning', () => {
        if (scenario.issues) {
          assert.equal(warnings.length, 1)
          for (const reason of scenario.issues) assert.ok(warnings[0].includes(reason), 'warning must retain: ' + reason)
          assert.match(warnings[0], /只显示原图与文字/)
        } else assert.deepEqual(warnings, [])
      })
      const doc = buildLayoutDoc({ meta: { id: 'paper-a', title: 'Synthetic table' },
        layout: { blocks: [block], figures: [{ index: 0, page: 1, kind: 'table' }], revision: 'synthetic-table-revision' },
        pdf: { path: 'synthetic.pdf', sha1: 'synthetic', bytes: 1, mtimeMs: 1 } })
      const paragraph = doc.paragraphs.find(p => p.kind === 'table')
      check(scenario.name + ' real document projection', () => {
        assert.ok(paragraph); assert.equal(paragraph.html, scenario.html); assert.equal(paragraph.text, plain)
        assert.equal(!!paragraph.table, !!scenario.accepted)
        assert.equal(paragraph.figureIndex, 0)
      })
      const f = await fixture('?embed=1&native=1', async url => {
        if (url.endsWith('/api/doc.get')) return { ok: true, json: async () => ({ ok: true, value: { doc, trans: { entries: {} } } }) }
      })
      await f.open()
      const figure = f.document.querySelector('figure.kind-table')
      check(scenario.name + ' full reader rendered', () => assert.ok(figure))
      check(scenario.name + ' reader grid gate', () => assert.equal(figure.querySelectorAll('table.lit-table').length, scenario.accepted ? 1 : 0))
      check(scenario.name + ' image fallback', () => assert.match(figure.querySelector('img').getAttribute('src'), /figure\?id=paper-a&index=0/))
      check(scenario.name + ' plain fallback', () => assert.equal(figure.querySelector('details.table-text pre').textContent, plain))
      if (scenario.accepted) check(scenario.name + ' complete grid and model', () => {
        assert.equal(paragraph.table.rows.length, scenario.rows); assert.equal(paragraph.table.cols, scenario.cols)
        assert.equal(paragraph.table.source, scenario.pdfRows ? 'pdf' : 'service')
        assert.equal(figure.querySelectorAll('table.lit-table tr').length, scenario.rows)
        if (scenario.last) assert.ok(figure.querySelector('table.lit-table').textContent.includes(scenario.last))
        if (scenario.name === 'spans and headers') {
          assert.equal(paragraph.table.headerRows, 1)
          assert.equal(paragraph.table.rows[1].cells[2].placeholder, true)
          assert.equal(paragraph.table.rows[2].cells[0].placeholder, true)
          assert.equal(figure.querySelectorAll('thead th').length, 4)
          assert.equal(figure.querySelectorAll('td').length, 6)
          assert.equal(figure.querySelector('[rowspan="2"]').textContent, 'R')
          assert.equal(figure.querySelector('[colspan="2"]').textContent, 'S')
        }
      })
    } catch (error) { fixtureErrors++; console.error('FIXTURE ERROR ' + scenario.name, error) }
  }
  const normal = { source: 'service', rows: [{ cells: [{ text: 'a' }, { text: 'b' }] }, { cells: [{ text: 'c' }, { text: 'd' }] }] }
  for (const [name, quality] of [
    ['producer rejection without reasons', { ok: false }],
    ['producer rejection with empty reasons', { ok: false, issues: [] }],
    ['producer reasons preserved', { ok: false, issues: ['first failure', 'second failure'] }],
  ]) {
    scenarios++
    check(name, () => {
      const model = { ...normal, quality }, before = structuredClone(model)
      const result = tableQuality(model)
      assert.equal(result.ok, false); assert.ok(result.reason)
      for (const reason of quality.issues || []) assert.ok(result.reason.includes(reason))
      assert.deepEqual(model, before, 'quality inspection must not mutate producer evidence')
    })
  }
  console.log(`Table quality reader: ${scenarios} scenarios / PASS ${passed} / FAIL ${failed} / fixtureErrors ${fixtureErrors}`)
  assert.equal(failed + fixtureErrors, 0, 'table quality reader regression')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runTableQualityReader()
