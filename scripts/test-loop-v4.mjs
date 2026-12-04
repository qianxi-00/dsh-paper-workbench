#!/usr/bin/env node
// Offline regression tests for Loop v4 lightweight engine, concurrency guard,
// checkpoint handoff, safe automatic workspace cleanup, and Minor/Major market PR helper.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { EXECUTION_DEFAULTS } from './loop/protocol.mjs'
import { acquireSession, claimIssue, launchSpec, main as loopCli, readState, recordOpenFinding, releaseClaim, releaseSession, saveCheckpoint } from './loop/v4.mjs'
import { inspectGitRepo, isLoopBranch, planWorkspaceCleanup, runCleanup } from './loop/cleanup.mjs'
import { buildCompareUrl, checkBruceEligibility, patchAwesomeYaml, resolveNpmCommand, shouldSubmitMarketPr } from './loop/market.mjs'

function mkTemp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)) }

test('launchSpec pins codex + xingchiapi/gpt-6.1-sol + xhigh and disables nested subagents', () => {
  const spec = launchSpec()
  assert.equal(spec.agent, 'codex')
  assert.equal(spec.model, 'xingchiapi/gpt-6.1-sol')
  assert.equal(spec.effort, 'xhigh')
  assert.equal(spec.allowNestedSubagents, false)
  assert.equal(spec.maxConcurrency, 6)
  assert.deepEqual(spec.argv, ['--agent', 'codex', '--model', 'xingchiapi/gpt-6.1-sol', '--effort', 'xhigh'])
  assert.throws(() => launchSpec({ effort: 'max' }), /xhigh/)
  assert.throws(() => launchSpec({ allowNestedSubagents: true }), /subagent/i)
  assert.throws(() => launchSpec({ model: 'other/model' }), /model/)
  assert.throws(() => launchSpec({ maxConcurrency: 7 }), /maxConcurrency/)
  assert.throws(() => launchSpec({ maxConcurrency: 99 }), /maxConcurrency/)
  assert.throws(() => launchSpec({ maxConcurrency: 0 }), /maxConcurrency/)
})

test('concurrency guard enforces <= 6 sessions including external workers and supports release', () => {
  const dir = mkTemp('loop-v4-conc-')
  try {
    for (let i = 1; i <= 4; i++) {
      const res = acquireSession(dir, { sessionId: `s-${i}`, role: 'open-a', roundId: 'r1', externalActive: 2 })
      assert.equal(res.ok, true)
    }
    // 4 tracked + 2 external = 6 -> 7th must fail; API cannot raise maxConcurrency above 6
    assert.throws(() => acquireSession(dir, { sessionId: 's-5', role: 'close-dev', roundId: 'r2', externalActive: 2 }), /Concurrency cap/)
    assert.throws(() => acquireSession(dir, { sessionId: 's-5', role: 'close-dev', roundId: 'r2', externalActive: 2, maxConcurrency: 7 }), /maxConcurrency/)
    // Idempotent re-acquire of existing session succeeds
    assert.equal(acquireSession(dir, { sessionId: 's-1', role: 'open-a', roundId: 'r1', externalActive: 2 }).idempotent, true)
    // Release frees a slot
    assert.equal(releaseSession(dir, { sessionId: 's-4' }).released, true)
    assert.equal(acquireSession(dir, { sessionId: 's-5', role: 'close-dev', roundId: 'r2', externalActive: 2 }).ok, true)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('claim lock prevents duplicate issue ownership across rounds and checkpoint writes handoff file', () => {
  const dir = mkTemp('loop-v4-claim-')
  const wt = mkTemp('loop-v4-wt-')
  try {
    const c1 = claimIssue(dir, { issue: 42, roundId: 'round-a', branch: 'agent/fix-42', worktree: wt })
    assert.equal(c1.claim.stage, 'DEVELOPING')
    assert.equal(claimIssue(dir, { issue: 42, roundId: 'round-a' }).idempotent, true)
    assert.throws(() => claimIssue(dir, { issue: 42, roundId: 'round-b' }), /already claimed/)

    const cp = saveCheckpoint(dir, {
      key: 'issue-42', issue: 42, role: 'close-dev', stage: 'FEATURE_QA',
      branch: 'agent/fix-42', sha: 'a'.repeat(40), worktree: wt, turnsUsed: 72,
      reason: 'turn-budget-handoff', summary: 'Implemented fix and unit test', nextStep: 'Run independent QA on commit aaa...',
    })
    assert.equal(cp.checkpoint.resumeSpec.effort, 'xhigh')
    assert.equal(JSON.parse(fs.readFileSync(path.join(wt, '.loop-checkpoint.json'), 'utf8')).nextStep, 'Run independent QA on commit aaa...')
    assert.equal(readState(dir).claims['42'].stage, 'FEATURE_QA')

    releaseClaim(dir, { issue: 42, status: 'DONE', reason: 'PR merged' })
    // Completed claim can be re-claimed in a future regression round if reopened
    assert.equal(claimIssue(dir, { issue: 42, roundId: 'round-c' }).claim.roundId, 'round-c')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(wt, { recursive: true, force: true })
  }
})

test('open-dedupe rejects duplicate fingerprints case-insensitively and CLI status works offline', async () => {
  const dir = mkTemp('loop-v4-open-')
  try {
    assert.equal(recordOpenFinding(dir, { fingerprint: 'VL-Cancel-Signal', title: 'VL cancel leak', issue: 99, roundId: 'r1' }).duplicate, false)
    const dup = recordOpenFinding(dir, { fingerprint: 'vl-cancel-signal', title: 'Same bug', roundId: 'r2' })
    assert.equal(dup.duplicate, true)
    assert.equal(dup.existing.issue, 99)

    const status = await loopCli(['status', '--dir', dir, '--offline'])
    assert.equal(status.schemaVersion, 4)
    assert.equal(status.openDedupeCount, 1)
    assert.equal(status.defaults.maxConcurrency, EXECUTION_DEFAULTS.maxConcurrency)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('cleanup planner protects dirty tracked worktrees, unmerged branches, active workers, and non-loop branches', () => {
  const plan = planWorkspaceCleanup({
    mainWorktreePath: '/repo/main',
    worktrees: [
      { path: '/repo/main', branch: 'dev', dirtyTracked: true },
      { path: '/repo/wt-merged-clean', branch: 'agent/fix-1', dirtyTracked: false },
      { path: '/repo/wt-merged-dirty', branch: 'agent/fix-2', dirtyTracked: true },
      { path: '/repo/wt-unmerged', branch: 'agent/wip-3', dirtyTracked: false },
      { path: '/repo/wt-active', branch: 'agent/fix-4', dirtyTracked: false },
      { path: '/repo/wt-human', branch: 'feat/human-work', dirtyTracked: false },
    ],
    localBranches: ['dev', 'main', 'agent/fix-1', 'agent/fix-2', 'agent/wip-3', 'agent/fix-4', 'feat/human-work', 'qianxi-00/loop-old'],
    remoteBranches: ['dev', 'agent/fix-1', 'agent/fix-2', 'agent/wip-3'],
    mergedBranches: new Set(['agent/fix-1', 'agent/fix-2', 'agent/fix-4', 'feat/human-work', 'qianxi-00/loop-old']),
    workers: [
      { dispatchId: 'ctx_live', state: 'ready', liveness: 'live', activity: 'working', worktreePath: '/repo/wt-active' },
      { dispatchId: 'ctx_dead', state: 'failed', liveness: 'exited', terminalState: 'reclaimable', worktreePath: '/repo/wt-merged-clean' },
    ],
  })
  assert.deepEqual(plan.removeWorktrees.map(w => w.branch), ['agent/fix-1'])
  assert.deepEqual(plan.removeLocalBranches.sort(), ['agent/fix-1', 'qianxi-00/loop-old'])
  assert.deepEqual(plan.removeRemoteBranches, ['agent/fix-1'])
  assert.deepEqual(plan.reclaimWorkers.map(w => w.dispatchId), ['ctx_dead'])
  assert.deepEqual(plan.skippedDirty.map(s => s.branch), ['agent/fix-2'])
  assert.deepEqual(plan.skippedUnmerged.map(s => s.branch), ['agent/wip-3'])
  assert.deepEqual(plan.skippedActive.map(s => s.branch), ['agent/fix-4'])
  assert.deepEqual(plan.skippedNonLoop.map(s => s.branch), ['feat/human-work'])
  assert.equal(plan.hasAlerts, true)
  assert.equal(isLoopBranch('dev'), false)
  assert.equal(isLoopBranch('agent/test'), true)
})

test('real temporary Git repo cleanup removes only merged clean Loop worktrees and preserves dirty/unmerged ones', () => {
  const base = mkTemp('loop-v4-gitclean-')
  const mainRepo = path.join(base, 'repo')
  const wtClean = path.join(base, 'wt-clean')
  const wtDirty = path.join(base, 'wt-dirty')
  const wtUnmerged = path.join(base, 'wt-unmerged')
  const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`)
    return r.stdout.trim()
  }
  try {
    fs.mkdirSync(mainRepo)
    git(mainRepo, 'init', '--initial-branch=dev')
    git(mainRepo, 'config', 'user.name', 'Test')
    git(mainRepo, 'config', 'user.email', 'test@example.invalid')
    fs.writeFileSync(path.join(mainRepo, 'a.txt'), 'init\n')
    git(mainRepo, 'add', '.'); git(mainRepo, 'commit', '-m', 'init')

    // Merged & clean
    git(mainRepo, 'worktree', 'add', '-b', 'agent/merged-clean', wtClean, 'dev')
    // Merged & dirty tracked
    git(mainRepo, 'worktree', 'add', '-b', 'agent/merged-dirty', wtDirty, 'dev')
    fs.writeFileSync(path.join(wtDirty, 'a.txt'), 'dirty\n')
    // Unmerged
    git(mainRepo, 'worktree', 'add', '-b', 'agent/unmerged-wip', wtUnmerged, 'dev')
    fs.writeFileSync(path.join(wtUnmerged, 'b.txt'), 'wip\n')
    git(wtUnmerged, 'add', '.'); git(wtUnmerged, 'commit', '-m', 'wip')

    const dry = runCleanup({ repoRoot: mainRepo, apply: false, deleteRemote: false })
    assert.deepEqual(dry.plan.removeWorktrees.map(w => w.branch), ['agent/merged-clean'])
    assert.deepEqual(dry.plan.skippedDirty.map(s => s.branch), ['agent/merged-dirty'])
    assert.deepEqual(dry.plan.skippedUnmerged.map(s => s.branch), ['agent/unmerged-wip'])

    const applied = runCleanup({ repoRoot: mainRepo, apply: true, deleteRemote: false })
    assert.equal(applied.executed.removedWorktrees.length, 1)
    assert.deepEqual(applied.executed.removedLocalBranches, ['agent/merged-clean'])
    assert.equal(fs.existsSync(wtClean), false)
    assert.equal(fs.existsSync(wtDirty), true)
    assert.equal(fs.existsSync(wtUnmerged), true)
    assert.ok(inspectGitRepo(mainRepo).localBranches.includes('agent/merged-dirty'))
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('market PR helper enforces Minor/Major policy, patches Awesome YAML, builds compare fallback and checks Bruce stars', () => {
  assert.equal(shouldSubmitMarketPr('1.3.0').eligible, true)
  assert.equal(shouldSubmitMarketPr('2.0.0').kind, 'major')
  assert.equal(shouldSubmitMarketPr('1.3.1').eligible, false)
  assert.equal(shouldSubmitMarketPr('1.3.1', { forcePatch: true }).eligible, true)
  assert.equal(shouldSubmitMarketPr('1.3.0-canary.1').eligible, false)

  const sampleYaml = `name: dsh-paper-workbench\nversion: "1.2.0"\ntarball: https://github.com/qianxi-00/dsh-paper-workbench/releases/download/v1.2.0/dsh-paper-workbench-1.2.0.tgz\n`
  const patched = patchAwesomeYaml(sampleYaml, { version: '1.3.0' })
  assert.equal(patched.changed, true)
  assert.match(patched.updated, /version: "1\.3\.0"/)
  assert.match(patched.updated, /v1\.3\.0\/dsh-paper-workbench-1\.3\.0\.tgz/)
  assert.equal(buildCompareUrl({ branch: 'update/dsh-paper-workbench-v1.3.0' }), 'https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/compare/main...qianxi-00:update/dsh-paper-workbench-v1.3.0?expand=1')
  assert.equal(checkBruceEligibility(4).eligible, false)
  assert.equal(checkBruceEligibility(5).eligible, true)
  // Windows-safe npm invocation without shell:true (resolves npm-cli.js via process.execPath)
  const npmCmd = resolveNpmCommand(['--version'])
  assert.equal(npmCmd.bin, process.execPath)
  const ver = spawnSync(npmCmd.bin, npmCmd.args, { encoding: 'utf8', shell: false, windowsHide: true })
  assert.equal(ver.status, 0, ver.stderr)
  assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+/)
})

test('cleanup redlines keep local vs remote merged sets separate and block explicit core/non-loop overrides', () => {
  // P1: local agent/probe is merged, remote origin/agent/probe has unmerged commits -> remote MUST NOT be deleted
  const plan = planWorkspaceCleanup({
    mainWorktreePath: '/repo/main',
    worktrees: [
      { path: '/repo/main', branch: 'dev', dirtyTracked: false },
      { path: '/repo/wt-test', branch: 'test', dirtyTracked: false },
      { path: '/repo/wt-human', branch: 'feat/human', dirtyTracked: false },
    ],
    localBranches: ['dev', 'test', 'agent/probe', 'feat/human'],
    remoteBranches: ['dev', 'agent/probe', 'feat/human'],
    mergedLocalBranches: new Set(['agent/probe', 'feat/human', 'test']),
    mergedRemoteBranches: new Set([]),
    explicitBranches: new Set(['test', 'feat/human']),
  })
  assert.deepEqual(plan.removeWorktrees, [])
  assert.deepEqual(plan.removeLocalBranches, ['agent/probe'])
  assert.deepEqual(plan.removeRemoteBranches, [])
  assert.ok(plan.skippedUnmerged.some(s => s.branch === 'origin/agent/probe'))
  assert.ok(plan.skippedNonLoop.some(s => s.branch === 'test'))
  assert.ok(plan.skippedNonLoop.some(s => s.branch === 'feat/human'))
})
