// Run in a separate process so a synchronous redaction regression has a hard deadline.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createReleaseClient, commandRun } from '../release-candidate-cli.mjs'
import { publicCommandEnv, sanitizeNpmText } from '../release-candidate.mjs'

const dir = mkdtempSync(path.join(os.tmpdir(), 'pb-npm-long-output-'))
try {
  const snapshot = path.join(dir, 'snapshot')
  mkdirSync(snapshot)
  writeFileSync(path.join(snapshot, 'package.json'), JSON.stringify({ name: 'dsh-paper-workbench', version: '1.2.3' }))
  for (const args of [['init', '--initial-branch=fixture'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture']]) assert.equal(commandRun('git', args, { cwd: snapshot }).status, 0)
  const identity = { prodSha: commandRun('git', ['rev-parse', 'HEAD'], { cwd: snapshot }).stdout.trim(), testedTree: commandRun('git', ['rev-parse', 'HEAD^{tree}'], { cwd: snapshot }).stdout.trim() }
  const names = ['NPM_TOKEN', 'NODE_AUTH_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'RELEASE_PRIVATE_KEY', 'RELEASE_QA_PRIVATE_KEY', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN']
  const credentials = Object.fromEntries(names.map((name, i) => [name, `synthetic-command-credential-${i}-281`]))
  const sensitive = `${Object.values(credentials).join(' ')} npm_synthetic281 ghp_synthetic281 Bearer bearer-value Basic basic-value password=synthetic-config-value https://url-user:synthetic-url-pass@registry.npmjs.org`
  const cases = [
    ['plain', 'x'.repeat(262144), 'npm error code E404'],
    // A credential longer than the retained tail must disappear before slicing.
    ['credentials', 'x'.repeat(262144) + ` ${sensitive} stdout-tail`, 'x'.repeat(262144) + ` token=${'synthetic-'.repeat(100)} stderr-tail`],
    ['near-buffer-limit', 'x'.repeat(8 * 1024 * 1024), 'x'.repeat(4 * 1024 * 1024) + ' npm error code E404'],
  ]
  for (const [name, stdout, stderr] of cases) {
    const build = path.join(dir, name); mkdirSync(build)
    const output = path.join(dir, `${name}.json`)
    writeFileSync(output, JSON.stringify({ stdout, stderr }))
    let childResult
    const client = createReleaseClient({ env: { ...publicCommandEnv(), ...credentials }, run: (bin, args, options) => {
      if (bin !== 'npm') return commandRun(bin, args, options)
      assert.equal(args[0], 'pack')
      for (const key of names) assert.equal(options.env[key], undefined)
      childResult = commandRun(process.execPath, ['-e', `const fs=require('node:fs'), out=JSON.parse(fs.readFileSync(process.argv[1])); fs.writeFileSync(1,out.stdout); fs.writeFileSync(2,out.stderr); process.exitCode=1`, output], options)
      return childResult
    } })
    const started = performance.now()
    assert.throws(() => client.packSnapshot(snapshot, identity, '1.2.3-canary.1', build), error => {
      assert.equal(childResult?.error, undefined)
      assert.equal(childResult?.status, 1)
      assert.equal(childResult.stdout, stdout)
      assert.equal(childResult.stderr, stderr)
      assert.match(error.message, /npm pack failed/)
      const evidence = JSON.parse(/command evidence (\{.*\})$/.exec(error.message)?.[1])
      assert.equal(evidence.exit, 1)
      assert.equal(evidence.signal, null)
      assert.equal(evidence.error, null)
      assert.ok(evidence.stdout.length <= 524 && evidence.stderr.length <= 524)
      assert.ok(error.message.length < 1500)
      if (name === 'credentials') {
        assert.match(evidence.stdout, /stdout-tail$/)
        assert.match(evidence.stderr, /token=\[REDACTED\] stderr-tail$/)
        for (const value of [...Object.values(credentials), 'npm_synthetic281', 'ghp_synthetic281', 'bearer-value', 'basic-value', 'synthetic-config-value', 'url-user:synthetic-url-pass', 'synthetic-']) assert.equal(error.message.includes(value), false)
      } else assert.match(evidence.stderr, /E404$/)
      return true
    })
    const elapsedMs = Math.round(performance.now() - started)
    assert.ok(elapsedMs < 10000, `${name} took ${elapsedMs}ms`)
    console.log(JSON.stringify({ name, stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr), elapsedMs, exit: 1 }))
  }
  // Preserve scheme matching even when the old pattern started after digits/punctuation.
  for (const scheme of ['https', 'git+ssh', '9https', '9+.-https', 'A', 'x'.repeat(262144)]) {
    assert.equal(sanitizeNpmText(`${scheme}://user:password@host`), `${scheme}://[REDACTED]@host`)
    assert.equal(sanitizeNpmText(`${scheme}://host/path`), `${scheme}://host/path`)
  }
  console.log('PASS long-output redaction and credential coverage')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
