#!/usr/bin/env node
// Automatic Loop v4 branch, worktree & Orca worker cleanup with strict safety redlines.
// Never force-deletes unmerged branches, non-Loop branches, active workers, or dirty tracked worktrees.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { CORE_BRANCHES, LOOP_BRANCH_PREFIXES, REPO_ID, need } from './protocol.mjs'
import { ORCA } from './env.mjs'

function norm(p) { return path.resolve(p).toLowerCase() }
export function isLoopBranch(branch, prefixes = LOOP_BRANCH_PREFIXES) {
  return typeof branch === 'string' && !CORE_BRANCHES.has(branch) && prefixes.some(p => branch.startsWith(p))
}

export function planWorkspaceCleanup({
  mainWorktreePath,
  worktrees = [],
  localBranches = [],
  remoteBranches = [],
  mergedLocalBranches = null,
  mergedRemoteBranches = null,
  mergedBranches = new Set(),
  workers = [],
  explicitBranches = new Set(),
  prefixes = LOOP_BRANCH_PREFIXES,
}) {
  const localMerged = mergedLocalBranches instanceof Set ? mergedLocalBranches : mergedBranches
  const remoteMerged = mergedRemoteBranches instanceof Set ? mergedRemoteBranches : mergedBranches
  const mainNorm = norm(mainWorktreePath)
  const activeWorktreeSet = new Set(
    workers
      .filter(w => w.liveness === 'live' || w.activity === 'working' || w.state === 'running')
      .map(w => w.worktreePath)
      .filter(Boolean)
      .map(norm),
  )

  const removeWorktrees = []
  const removeLocalBranches = []
  const removeRemoteBranches = []
  const reclaimWorkers = []
  const skippedDirty = []
  const skippedUnmerged = []
  const skippedActive = []
  const skippedNonLoop = []

  const wtByBranch = new Map()
  for (const wt of worktrees) {
    if (norm(wt.path) === mainNorm) continue
    if (wt.branch) wtByBranch.set(wt.branch, wt)
    if (wt.branch && CORE_BRANCHES.has(wt.branch)) {
      skippedNonLoop.push({ path: wt.path, branch: wt.branch, reason: 'core branch protected (redline)' })
      continue
    }
    const eligibleBranch = !wt.branch || isLoopBranch(wt.branch, prefixes)
    if (!eligibleBranch) {
      skippedNonLoop.push({ path: wt.path, branch: wt.branch, reason: 'non-loop branch prefix' })
      continue
    }
    if (activeWorktreeSet.has(norm(wt.path))) {
      skippedActive.push({ path: wt.path, branch: wt.branch, reason: 'active Orca worker running' })
      continue
    }
    if (wt.dirtyTracked) {
      skippedDirty.push({ path: wt.path, branch: wt.branch, reason: 'uncommitted tracked changes (redline protected)' })
      continue
    }
    if (wt.branch && !localMerged.has(wt.branch)) {
      skippedUnmerged.push({ path: wt.path, branch: wt.branch, reason: 'branch not merged into dev/prod/main' })
      continue
    }
    removeWorktrees.push({ path: wt.path, branch: wt.branch || null })
  }

  const protectedBranchSet = new Set([
    ...skippedDirty.map(s => s.branch),
    ...skippedActive.map(s => s.branch),
    ...skippedUnmerged.map(s => s.branch),
  ].filter(Boolean))

  for (const branch of localBranches) {
    if (CORE_BRANCHES.has(branch) || protectedBranchSet.has(branch)) continue
    if (!isLoopBranch(branch, prefixes)) {
      if (explicitBranches.has(branch)) skippedNonLoop.push({ path: null, branch, reason: 'non-loop branch prefix (explicit override blocked)' })
      continue
    }
    if (!localMerged.has(branch)) {
      if (!wtByBranch.has(branch)) skippedUnmerged.push({ path: null, branch, reason: 'local branch not merged into dev/prod/main' })
      continue
    }
    removeLocalBranches.push(branch)
  }

  for (const branch of remoteBranches) {
    if (CORE_BRANCHES.has(branch) || protectedBranchSet.has(branch)) continue
    if (!isLoopBranch(branch, prefixes)) {
      if (explicitBranches.has(branch)) skippedNonLoop.push({ path: null, branch, reason: 'non-loop remote branch prefix (explicit override blocked)' })
      continue
    }
    if (!remoteMerged.has(branch)) {
      skippedUnmerged.push({ path: null, branch: `origin/${branch}`, reason: 'remote branch not merged into dev/prod/main' })
      continue
    }
    removeRemoteBranches.push(branch)
  }

  for (const w of workers) {
    if (['exited', 'dead'].includes(w.liveness) || ['failed', 'stopped'].includes(w.state) || w.terminalState === 'reclaimable') {
      reclaimWorkers.push({ dispatchId: w.dispatchId, state: w.state, liveness: w.liveness })
    }
  }

  return {
    removeWorktrees,
    removeLocalBranches,
    removeRemoteBranches,
    reclaimWorkers,
    skippedDirty,
    skippedUnmerged,
    skippedActive,
    skippedNonLoop,
    hasAlerts: skippedDirty.length > 0,
  }
}

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30000, shell: false, windowsHide: true })
  return { ok: res.status === 0, stdout: (res.stdout || '').trim(), stderr: (res.stderr || '').trim() }
}

export function inspectGitRepo(repoRoot, baseRefs = ['dev', 'origin/dev', 'origin/main', 'origin/prod']) {
  const top = git(repoRoot, ['rev-parse', '--show-toplevel'])
  need(top.ok, `Not a git repo: ${repoRoot}`)
  const mainWorktreePath = top.stdout
  const wtRaw = git(mainWorktreePath, ['worktree', 'list', '--porcelain']).stdout
  const worktrees = []
  let cur = null
  for (const line of wtRaw.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (cur) worktrees.push(cur)
      cur = { path: line.slice(9).trim(), branch: null, dirtyTracked: false }
    } else if (cur && line.startsWith('branch refs/heads/')) {
      cur.branch = line.slice('branch refs/heads/'.length).trim()
    }
  }
  if (cur) worktrees.push(cur)
  for (const wt of worktrees) {
    if (norm(wt.path) === norm(mainWorktreePath) || !fs.existsSync(wt.path)) continue
    const st = git(wt.path, ['status', '--porcelain', '--untracked-files=no'])
    wt.dirtyTracked = st.ok && st.stdout.length > 0
  }

  const localBranches = git(mainWorktreePath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).stdout.split(/\r?\n/).filter(Boolean)
  const remoteBranches = git(mainWorktreePath, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin']).stdout
    .split(/\r?\n/).filter(Boolean).filter(r => r !== 'origin/HEAD' && r.startsWith('origin/')).map(r => r.slice('origin/'.length))

  const mergedLocalBranches = new Set()
  const mergedRemoteBranches = new Set()
  for (const base of baseRefs) {
    const check = git(mainWorktreePath, ['rev-parse', '--verify', '--quiet', base])
    if (!check.ok) continue
    for (const line of git(mainWorktreePath, ['branch', '--merged', base, '--format=%(refname:short)']).stdout.split(/\r?\n/).filter(Boolean)) mergedLocalBranches.add(line)
    for (const line of git(mainWorktreePath, ['branch', '-r', '--merged', base, '--format=%(refname:short)']).stdout.split(/\r?\n/).filter(Boolean)) {
      if (line.startsWith('origin/') && line !== 'origin/HEAD') mergedRemoteBranches.add(line.slice('origin/'.length))
    }
  }
  return { mainWorktreePath, worktrees, localBranches, remoteBranches, mergedLocalBranches, mergedRemoteBranches }
}

function listOrcaWorkers() {
  if (!fs.existsSync(ORCA)) return []
  const res = spawnSync(ORCA, ['orchestration', 'worker-list', '--json'], { encoding: 'utf8', timeout: 10000, shell: false, windowsHide: true })
  if (res.status !== 0) return []
  try {
    const parsed = JSON.parse(res.stdout)
    return (parsed?.result?.workers || parsed?.workers || []).map(w => ({
      dispatchId: w.dispatchId || w.id,
      state: w.state,
      liveness: w.liveness,
      activity: w.activity,
      terminalState: w.terminalState,
      worktreePath: typeof w.workspace === 'string' && w.workspace.includes('::') ? w.workspace.split('::')[1] : w.worktreePath || null,
    }))
  } catch { return [] }
}

export function runCleanup({ repoRoot, apply = false, deleteRemote = true, explicitBranches = [] }) {
  const inspected = inspectGitRepo(repoRoot)
  const workers = listOrcaWorkers()
  const plan = planWorkspaceCleanup({ ...inspected, workers, explicitBranches: new Set(explicitBranches) })
  const executed = { removedWorktrees: [], removedLocalBranches: [], removedRemoteBranches: [], errors: [] }
  if (apply) {
    for (const wt of plan.removeWorktrees) {
      let ok = false
      if (fs.existsSync(ORCA)) {
        const orcaRes = spawnSync(ORCA, ['worktree', 'remove', '--id', `${REPO_ID}::${wt.path.replace(/\\/g, '/')}`, '--json'], { encoding: 'utf8', timeout: 20000, shell: false, windowsHide: true })
        ok = orcaRes.status === 0
      }
      if (!ok) {
        const g = git(inspected.mainWorktreePath, ['worktree', 'remove', wt.path])
        ok = g.ok
        if (!ok) executed.errors.push(`worktree ${wt.path}: ${g.stderr}`)
      }
      if (ok) executed.removedWorktrees.push(wt.path)
    }
    git(inspected.mainWorktreePath, ['worktree', 'prune'])
    for (const b of plan.removeLocalBranches) {
      const g = git(inspected.mainWorktreePath, ['branch', '-d', b])
      if (g.ok) executed.removedLocalBranches.push(b)
      else executed.errors.push(`local branch ${b}: ${g.stderr}`)
    }
    if (deleteRemote) {
      for (const b of plan.removeRemoteBranches) {
        const g = git(inspected.mainWorktreePath, ['push', 'origin', '--delete', b])
        if (g.ok) executed.removedRemoteBranches.push(b)
        else executed.errors.push(`remote branch ${b}: ${g.stderr}`)
      }
    }
  }
  return { mode: apply ? 'apply' : 'dry-run', plan, executed }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const noRemote = args.includes('--no-remote')
  const rootIdx = args.indexOf('--repo-root')
  const repoRoot = rootIdx >= 0 && args[rootIdx + 1] ? args[rootIdx + 1] : process.cwd()
  const branchIdx = args.indexOf('--branch')
  const explicitBranches = branchIdx >= 0 && args[branchIdx + 1] ? [args[branchIdx + 1]] : []
  try { console.log(JSON.stringify(runCleanup({ repoRoot, apply, deleteRemote: !noRemote, explicitBranches }), null, 2)) }
  catch (err) { console.error(JSON.stringify({ error: err.message })); process.exitCode = 1 }
}
