#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-env-'))
try {
  const { libraryEnv, childEnvironment, validateProject, runControlled, redact, ORCA } = await import('./loop/env.mjs')
  const lib = { env: [{ name: 'GH_TOKEN', value: 'synthetic-gh-secret' }, { name: 'HTTPS_PROXY', value: 'http://u:synthetic-proxy-secret@localhost:7897' }, { name: 'OPENAI_API_KEY', value: 'synthetic-provider-key' }] }
  const values = libraryEnv(lib)
  assert.equal(values.GH_TOKEN, 'synthetic-gh-secret')
  assert.equal(values.OPENAI_API_KEY, undefined)
  assert.throws(() => libraryEnv({ env: { GH_TOKEN: 'wrong-shape' } }), /shape/i)
  assert.throws(() => libraryEnv({ env: [...lib.env, lib.env[0]] }), /duplicate/i)
  const env = childEnvironment(values, ['GH_TOKEN'], { Path: process.env.Path || process.env.PATH, SystemRoot: process.env.SystemRoot, OPENAI_API_KEY: 'parent-key', NODE_OPTIONS: '--require evil', GH_TOKEN: 'parent-gh', NPM_TOKEN: 'parent-npm', HOME: temp })
  const probe = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify({gh:!!process.env.GH_TOKEN,provider:!!process.env.OPENAI_API_KEY,node:!!process.env.NODE_OPTIONS,npm:!!process.env.NPM_TOKEN}))'], { env, encoding: 'utf8' })
  assert.equal(probe.status, 0, probe.stderr)
  assert.deepEqual(JSON.parse(probe.stdout), { gh: true, provider: false, node: false, npm: false })
  assert.equal(env.GITHUB_TOKEN, undefined)
  assert.equal(env.CLOUDFLARE_API_TOKEN, undefined)
  const noCredentialChild = childEnvironment(values, [], { Path: process.env.Path || process.env.PATH, SystemRoot: process.env.SystemRoot, GH_TOKEN: 'parent-token' })
  assert.equal(noCredentialChild.GH_TOKEN, undefined)
  const signerTrust = childEnvironment(values, ['RELEASE_TRUSTED_KEYS'], { ...process.env, RELEASE_TRUSTED_KEYS: '{"synthetic":{"publicKey":"synthetic-only","role":"qa"}}' })
  assert.equal(signerTrust.RELEASE_TRUSTED_KEYS, '{"synthetic":{"publicKey":"synthetic-only","role":"qa"}}')
  assert.equal(signerTrust.NPM_TOKEN, undefined)
  assert.throws(() => childEnvironment(values, ['RELEASE_TRUSTED_KEYS'], {}), /Missing.*RELEASE_TRUSTED_KEYS/)
  assert.throws(() => childEnvironment({}, ['GH_TOKEN']), /Missing.*GH_TOKEN/)
  assert.equal(redact('synthetic-gh-secret http://u:synthetic-proxy-secret@localhost:7897', values).includes('synthetic-'), false)
  const git = (...args) => { const r = spawnSync('git', args, { cwd: temp, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
  git('init'); git('remote', 'add', 'origin', 'https://github.com/qianxi-00/dsh-paper-workbench.git')
  const registration = { project: 'github:qianxi-00/dsh-paper-workbench', repoId: '0fb1cf81-9fa3-4b3a-b6f3-caf6af841f6f', source: temp, registered: [{ path: temp, repoId: '0fb1cf81-9fa3-4b3a-b6f3-caf6af841f6f', projectId: 'github:qianxi-00/dsh-paper-workbench', hostId: 'local' }] }
  validateProject(temp, registration)
  assert.throws(() => validateProject(os.tmpdir(), registration), /registered|root/i)
  assert.throws(() => validateProject(temp, { ...registration, repoId: 'c7d76b4c-4797-40b5-bb7a-b72c6f26a80c' }), /project/i)
  const foreign = path.join(temp, 'foreign-source')
  fs.mkdirSync(foreign)
  assert.equal(spawnSync('git', ['init'], { cwd: foreign, encoding: 'utf8' }).status, 0)
  assert.throws(() => validateProject(temp, { ...registration, source: foreign }), /rooted in registered source/i)
  assert.throws(() => runControlled({ cwd: temp, registration, values, command: 'node', args: ['-e', 'process.stdout.write(process.env.GH_TOKEN)'] }), /controlled|allowed/i)
  assert.throws(() => runControlled({ cwd: temp, registration, values, command: 'gh', args: ['api', 'https://attacker.invalid'] }), /controlled|allowed/i)
  assert.throws(() => runControlled({ cwd: temp, registration, values, command: 'gh', args: ['api', 'repos/qianxi-00/dsh-paper-workbench/issues', '--method', 'POST'] }), /controlled|allowed/i)
  // Mailbox reads are pinned to one chat handle and a 100-row page; sends never go through the controlled reader.
  for (const args of [['orchestration', 'inbox', '--terminal', 'term_other', '--limit', '100', '--json', '--full'], ['orchestration', 'inbox', '--terminal', 'orca_session_id:abc', '--limit', '1000', '--json', '--full'], ['orchestration', 'inbox', '--limit', '100', '--json', '--full'], ['orchestration', 'send', '--to', 'bot:open-a', '--chat', 'new', '--json']])
    assert.throws(() => runControlled({ cwd: temp, registration, values, command: ORCA, args }), /controlled|allowed/i)
  git('remote', 'set-url', 'origin', 'https://github.com/other/repo.git')
  assert.throws(() => validateProject(temp, registration), /origin/i)
  console.log('PASS Library whitelist/shape, real child provider isolation, required credential, redaction, registered repo/cwd, controlled argv')
} finally {
  if (path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep)) fs.rmSync(temp, { recursive: true, force: true })
}
