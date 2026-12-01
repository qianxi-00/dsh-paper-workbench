#!/usr/bin/env node
// All regression children use disposable data/profile/cache and no live AI/OCR credentials.
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

const temp = mkdtempSync(path.join(os.tmpdir(), 'loop-corrective-regression-'))
try {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/(?:TOKEN|API_KEY|SECRET|PASSWORD|CREDENTIAL|AUTH)/i.test(key)) delete env[key]
  const python = 'C:/Users/15146/AppData/Roaming/uv/python/cpython-3.13.15-windows-x86_64-none/python.exe'
  const profile = path.join(temp, 'profile'), cache = path.join(temp, 'cache'), data = path.join(temp, 'data')
  for (const dir of [profile, cache, data]) mkdirSync(dir, { recursive: true })
  Object.assign(env, { DSH_PAPER_PYTHON: python, PYTHONUTF8: '1', PB_FORCE_SYNTH_SAMPLE: '1', PADDLE_OCR_TOKEN: '', DSH_PAPER_WORKBENCH_DATA: data, HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: cache, XDG_CACHE_HOME: cache, npm_config_cache: cache })
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') || 'PATH'
  env[pathKey] = `${path.dirname(python)}${path.delimiter}${env[pathKey] || ''}`
  let args = process.argv.slice(2)
  const full = args[0] === '--npm-test'
  if (full) args = [path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), 'test']
  console.log(`ISOLATED regression; Python=${python}; synthetic temp data/profile/cache; live credential variables removed`)
  const result = spawnSync(process.execPath, args, { env, ...(full ? { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 } : { stdio: 'inherit' }), shell: false, windowsHide: true })
  if (full) {
    const output = `${result.stdout || ''}\n${result.stderr || ''}`
    for (const line of output.split(/\r?\n/)) if (/^\s*ISOLATED regression\b|\bSKIP(?:PED)?\b|\bFAIL(?:ED)?\b|❌|✖|ℹ\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration)\b|>\s+.*(?:npm test|posttest)/i.test(line)) console.log(line)
    if (result.status !== 0) console.error(output.slice(-16000))
    console.log(`ISOLATED npm test including posttest exit=${result.status}`)
  }
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally { rmSync(temp, { recursive: true, force: true }) }
