import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'
import net from 'node:net'
import os from 'node:os'

const evidence = os.tmpdir()
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const run = await fs.mkdtemp(path.join(evidence, 'run-'))
const hook = path.join(run, 'python-hook')
await fs.mkdir(hook)
process.env.DSH_PAPER_WORKBENCH_DATA = path.join(run, 'data')
const { findPython } = await import('../lib/pdf.js')
const python = (await findPython())?.python
assert.ok(python, 'Regression requires Python + PyMuPDF, as does the existing PDF suite')
Object.assign(process.env, {
  DSH_PAPER_WORKBENCH_DATA: path.join(run, 'data'),
  PB_DB_ENGINE: 'json', PB_DB_PATH: path.join(run, 'data', 'workbench.json'),
  PB_FORCE_SYNTH_SAMPLE: '1', PYTHONUTF8: '1', PADDLE_OCR_TOKEN: '',
  DSH_PAPER_PYTHON: python, PYTHONPATH: hook, PYTHONNOUSERSITE: '1',
  OPEN_A_EVIDENCE: run,
})
let networkAttempts = 0
globalThis.fetch = async () => { networkAttempts++; throw new Error('Offline fixture: network forbidden') }
net.Socket.prototype.connect = function () { networkAttempts++; throw new Error('Offline fixture: network forbidden') }
await fs.writeFile(path.join(run, 'mode.txt'), 'pass')
await fs.writeFile(path.join(hook, 'sitecustomize.py'), [
  'import json, os, sys',
  'from pathlib import Path',
  'root = Path(os.environ["OPEN_A_EVIDENCE"])',
  'if len(sys.argv) > 1 and sys.argv[1] == "text":',
  '    mode = (root / "mode.txt").read_text(encoding="utf-8").strip()',
  '    with (root / "python-events.jsonl").open("a", encoding="utf-8") as out:',
  '        out.write(json.dumps({"command": "text", "mode": mode}) + "\\n")',
  '    if mode == "fail":',
  '        print(json.dumps({"ok": False, "error": "SYNTHETIC transient PDF extraction failure"}), flush=True)',
  '        os._exit(7)',
  '',
].join('\n'))
const moduleAt = name => pathToFileURL(path.join(repo, 'lib', name)).href
const { childEnvironment } = await import(pathToFileURL(path.join(repo, 'scripts/loop/env.mjs')))
const generatorEnv = childEnvironment({}, [], process.env)
Object.assign(generatorEnv, { PYTHONUTF8: '1', PB_FORCE_SYNTH_SAMPLE: '1', PADDLE_OCR_TOKEN: '' })
const alpha = 'Alpha edition: the measured baseline remains stable.'
const beta = 'Beta replacement edition: the measured result has changed substantially.'
for (const [name, text] of [['alpha', alpha], ['beta', beta]]) {
  execFileSync(python, ['-I', '-c',
    'import fitz,sys; d=fitz.open(); p=d.new_page(); p.insert_text((72,150),sys.argv[2],fontsize=11); d.save(sys.argv[1]); d.close()',
    path.join(run, name + '.pdf'), text], { env: generatorEnv, windowsHide: true, timeout: 20000 })
}
const store = await import(moduleAt('store.js'))
const pdf = await import(moduleAt('pdf.js'))
const model = await import(moduleAt('doc.js'))
await store.setConfig({ python })
const checks = []
function check(name, actual, expected) {
  const pass = JSON.stringify(actual) === JSON.stringify(expected)
  checks.push({ name, pass, actual, expected })
  console.log((pass ? 'PASS ' : 'FAIL ') + name + ': ' + JSON.stringify({ actual, expected }))
}
const contents = value => value.doc.paragraphs.map(p => p.text).join('\n')
const sha1 = value => createHash('sha1').update(value).digest('hex')
function restart(id) {
  const env = { ...generatorEnv }
  for (const key of ['DSH_PAPER_WORKBENCH_DATA', 'PB_DB_ENGINE', 'PB_DB_PATH', 'DSH_PAPER_PYTHON', 'PYTHONUTF8', 'PB_FORCE_SYNTH_SAMPLE', 'PADDLE_OCR_TOKEN', 'PYTHONPATH', 'OPEN_A_EVIDENCE', 'NODE_OPTIONS', 'PB_OFFLINE_LOG']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  const reader = [
    'import { pathToFileURL } from "node:url";',
    'const model = await import(pathToFileURL(process.argv[1]));',
    'const store = await import(pathToFileURL(process.argv[2]));',
    'try { const result = await model.getDoc(process.argv[3]);',
    'console.log(JSON.stringify({ text: result.doc.paragraphs.map(p => p.text).join("\\n"), sha1: result.doc.pdf.sha1, built: result.built, stale: Boolean(result.stale) }));',
    '} finally { await store.closeDb(); }',
  ].join('\n')
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', reader,
    path.join(repo, 'lib/doc.js'), path.join(repo, 'lib/store.js'), id],
  { env, encoding: 'utf8', windowsHide: true, timeout: 20000 }).trim())
}
const alphaBytes = await fs.readFile(path.join(run, 'alpha.pdf'))
const betaBytes = await fs.readFile(path.join(run, 'beta.pdf'))
assert.notEqual(alphaBytes.length, betaBytes.length, 'This is not a same-size/mtime cache collision')
const observations = []
try {
  for (const fault of [false, true]) {
    const id = fault ? 'transient-failure' : 'normal-replacement'
    const input = path.join(run, id + '.pdf')
    await fs.writeFile(input, alphaBytes)
    await store.addPaper({ id, title: 'Synthetic document recovery ' + id, srcPath: input, storage: 'link', pageCount: 1 })
    const first = await model.getDoc(id)
    check(id + ': initial real PDF text', contents(first), alpha)
    check(id + ': initial fingerprint', first.doc.pdf.sha1, sha1(alphaBytes))
    await fs.writeFile(input, betaBytes)
    model.invalidateDocCache(id)
    await fs.writeFile(path.join(run, 'mode.txt'), fault ? 'fail' : 'pass')
    if (fault) {
      await assert.rejects(pdf.extractText(input), /SYNTHETIC transient PDF extraction failure/)
      check(id + ': real bridge rejects the injected failure', true, true)
    }
    const next = await model.getDoc(id)
    const nextDisk = await store.readDoc(id)
    const nextText = await store.readTextCache(id)
    observations.push({ id, phase: 'after-replacement', built: next.built, stale: Boolean(next.stale),
      documentText: contents(next), documentSha1: next.doc.pdf.sha1, persistedSha1: nextDisk.pdf.sha1,
      expectedCurrentSha1: sha1(betaBytes), textCacheSize: nextText.source.size, currentSize: betaBytes.length })
    console.log('OBS ' + JSON.stringify(observations.at(-1)))
    if (fault) {
      check(id + ': stale flag after failed extraction', Boolean(next.stale), true)
      check(id + ': do not relabel old paragraphs with replacement PDF identity', nextDisk.pdf.sha1, first.doc.pdf.sha1)
      check(id + ': failed refresh does not report a build', next.built, false)
      check(id + ': in-memory fallback keeps the old source identity', next.doc.pdf.sha1, first.doc.pdf.sha1)
      const failedRestart = restart(id)
      check(id + ': restart during failure retains stale old text', [failedRestart.text, failedRestart.stale, failedRestart.sha1], [alpha, true, first.doc.pdf.sha1])
    } else {
      check(id + ': normal replacement returns Beta', contents(next), beta)
      check(id + ': normal replacement has current fingerprint', next.doc.pdf.sha1, sha1(betaBytes))
    }
    await fs.writeFile(path.join(run, 'mode.txt'), 'pass')
    if (fault) check(id + ': first ordinary read after restart recovers Beta', restart(id).text, beta)
    const recovered = await model.getDoc(id)
    const recoveredText = await store.readTextCache(id)
    const recoveredDisk = await store.readDoc(id)
    const textCacheContents = recoveredText.pages.flatMap(p => p.blocks.map(b => b.text)).join('\n')
    observations.push({ id, phase: 'after-parser-recovery', built: recovered.built, stale: Boolean(recovered.stale),
      documentText: contents(recovered), textCacheContents, persistedDocumentText: recoveredDisk.paragraphs.map(p => p.text).join('\n') })
    console.log('OBS ' + JSON.stringify(observations.at(-1)))
    check(id + ': recovered text cache contains Beta', textCacheContents, beta)
    check(id + ': next ordinary read returns recovered Beta', contents(recovered), beta)
    check(id + ': persisted document returns recovered Beta', recoveredDisk.paragraphs.map(p => p.text).join('\n'), beta)
    if (fault) {
      model.invalidateDocCache(id)
      check(id + ': memory invalidation alone recovers Beta', contents(await model.getDoc(id)), beta)
      const restarted = restart(id)
      console.log('RESTART_OBS ' + JSON.stringify(restarted))
      await fs.writeFile(path.join(run, 'restart-result.json'), JSON.stringify(restarted, null, 2))
      check(id + ': a fresh Node process recovers Beta', restarted.text, beta)
      const forced = await model.getDoc(id, { rebuild: true })
      check(id + ': explicit rebuild is a working diagnostic control', contents(forced), beta)
    }
  }
  // A stale text cache without doc.json must never become current PDF text either.
  const id = 'cold-stale-text'
  const input = path.join(run, id + '.pdf')
  await fs.writeFile(input, alphaBytes)
  await store.addPaper({ id, title: 'Unparsed synthetic document', srcPath: input, storage: 'link', pageCount: 1 })
  await model.getDoc(id)
  await store.removeDoc(id)
  await fs.writeFile(input, betaBytes)
  model.invalidateDocCache(id)
  await fs.writeFile(path.join(run, 'mode.txt'), 'fail')
  await assert.rejects(model.getDoc(id), /SYNTHETIC transient PDF extraction failure/)
  check('no doc: stale text cannot be promoted', await store.readDoc(id), null)
  await fs.writeFile(path.join(run, 'mode.txt'), 'pass')
  check('no doc: ordinary read heals degraded fallback', contents(await model.getDoc(id)), beta)
  await store.writeOcr(id, '## p.1\n\nOffline OCR fallback retains readable content.')
  await store.removeDoc(id)
  await store.writeTextCache(id, null)
  await fs.writeFile(path.join(run, 'mode.txt'), 'fail')
  const ocr = await model.getDoc(id)
  check('OCR fallback survives extraction failure without claiming current PDF identity',
    [contents(ocr).includes('Offline OCR fallback'), ocr.doc.pdf.sha1, Boolean(ocr.stale)], [true, '', true])
  await fs.writeFile(path.join(run, 'mode.txt'), 'pass')
  const healed = await model.getDoc(id)
  check('OCR fallback heals to current text after extraction recovers', [contents(healed), healed.doc.pdf.sha1], [beta, sha1(betaBytes)])
  // A successful extraction with empty blocks is a valid scanned page, not a failure.
  await store.removeDoc(id)
  const stat = await fs.stat(input)
  await store.writeTextCache(id, { source: { path: input, size: stat.size, mtimeMs: stat.mtimeMs }, pages: [{ n: 1, w: 595, h: 842, blocks: [] }] })
  const scanned = await model.getDoc(id)
  check('valid scanned text layer keeps OCR fallback and current identity', [contents(scanned).includes('Offline OCR fallback'), scanned.doc.pdf.sha1, Boolean(scanned.stale)], [true, sha1(betaBytes), false])
  await store.removeDoc(id)
  await store.writeOcr(id, '')
  check('valid scanned page without OCR remains degraded', (await model.getDoc(id)).doc.degraded, true)
} finally {
  await store.closeDb()
  check('no network attempts', networkAttempts, 0)
  const result = { fingerprint: 'doc-cache-stale-text-promoted-after-extraction-failure', run,
    checks, observations, networkAttempts, passed: checks.filter(c => c.pass).length, failed: checks.filter(c => !c.pass).length }
  await fs.writeFile(path.join(run, 'result.json'), JSON.stringify(result, null, 2))
  console.log('RESULT ' + JSON.stringify({ run, passed: result.passed, failed: result.failed, networkAttempts }))
  process.exitCode = result.failed ? 1 : 0
}
