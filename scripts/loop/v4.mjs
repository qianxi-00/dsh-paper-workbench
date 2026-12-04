#!/usr/bin/env node
// Lightweight Orca Loop v4 state, concurrency guard, claim lock, checkpoint & release seam.
// GitHub Issues/PRs/CI remain the source of truth; local JSON holds only minimal coordination locks.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { EXECUTION_DEFAULTS, REPO, ROLES, digest, need } from './protocol.mjs'
import { ORCA, childEnvironment, diagnostics, loadLibrary } from './env.mjs'

export const DEFAULT_DIR = path.join(os.homedir(), 'loop', 'dsh-paper-workbench', 'v4')
const STATE_FILE = 'state.json'
const LOCK_FILE = 'lock.json'
const PHASE_RANK = { canary: 1, probe: 2, stable: 3, close: 4 }

export function emptyState() {
  return {
    schemaVersion: 4,
    updatedAt: null,
    activeSessions: {},
    claims: {},
    checkpoints: {},
    openDedupe: {},
    candidate: null,
    candidates: {},
  }
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true }
  catch (err) { return err?.code !== 'ESRCH' }
}

function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const fd = fs.openSync(tmp, 'w', 0o600)
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n', 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
}

export function readState(dir = DEFAULT_DIR) {
  const file = path.join(dir, STATE_FILE)
  if (!fs.existsSync(file)) return emptyState()
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  need(parsed?.schemaVersion === 4, `Unsupported Loop v4 state schemaVersion: ${parsed?.schemaVersion}`)
  return parsed
}

export function withLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true })
  const lockPath = path.join(dir, LOCK_FILE)
  const payload = JSON.stringify({ pid: process.pid, at: new Date().toISOString() })
  let acquired = false
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600)
      try { fs.writeFileSync(fd, payload); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      acquired = true
      break
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      let existing = null
      try { existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')) } catch { existing = null }
      if (existing && !pidAlive(existing.pid)) {
        try { fs.unlinkSync(lockPath) } catch { /* retry */ }
        continue
      }
      throw new Error(`Loop state locked by live PID ${existing?.pid ?? 'unknown'}; retry after it exits`)
    }
  }
  need(acquired, 'Failed to acquire Loop v4 lock')
  try {
    const state = readState(dir)
    const result = fn(state)
    state.updatedAt = new Date().toISOString()
    writeAtomic(path.join(dir, STATE_FILE), state)
    return result
  } finally {
    try { fs.unlinkSync(lockPath) } catch { /* already released */ }
  }
}

export function launchSpec(extra = {}) {
  const spec = {
    agent: EXECUTION_DEFAULTS.agent,
    model: EXECUTION_DEFAULTS.model,
    effort: EXECUTION_DEFAULTS.effort,
    allowNestedSubagents: EXECUTION_DEFAULTS.allowNestedSubagents,
    maxConcurrency: EXECUTION_DEFAULTS.maxConcurrency,
    checkpointTurnThreshold: EXECUTION_DEFAULTS.checkpointTurnThreshold,
    ...extra,
  }
  need(spec.agent === EXECUTION_DEFAULTS.agent, `Only ${EXECUTION_DEFAULTS.agent} harness is permitted`)
  need(spec.model === EXECUTION_DEFAULTS.model, `Only ${EXECUTION_DEFAULTS.model} model is permitted`)
  need(spec.effort === EXECUTION_DEFAULTS.effort, `Only ${EXECUTION_DEFAULTS.effort} reasoning effort is permitted`)
  need(spec.allowNestedSubagents === false, 'Nested subagents are disabled to protect the 10-session upstream cap')
  need(Number.isSafeInteger(spec.maxConcurrency) && spec.maxConcurrency >= 1 && spec.maxConcurrency <= EXECUTION_DEFAULTS.maxConcurrency, `maxConcurrency must be an integer between 1 and ${EXECUTION_DEFAULTS.maxConcurrency}`)
  spec.argv = ['--agent', spec.agent, '--model', spec.model, '--effort', spec.effort]
  return spec
}

export function acquireSession(dir, { sessionId, role, roundId, worktree = null, externalActive = 0, maxConcurrency = EXECUTION_DEFAULTS.maxConcurrency }) {
  need(ROLES.includes(role), `Unknown role: ${role}`)
  need(typeof sessionId === 'string' && sessionId.trim(), 'sessionId required')
  need(typeof roundId === 'string' && roundId.trim(), 'roundId required')
  const spec = launchSpec({ maxConcurrency })
  return withLock(dir, (state) => {
    if (state.activeSessions[sessionId]) {
      return { ok: true, idempotent: true, activeCount: Object.keys(state.activeSessions).length + externalActive, spec }
    }
    const current = Object.keys(state.activeSessions).length + Math.max(0, Number(externalActive) || 0)
    need(current < maxConcurrency, `Concurrency cap reached (${current}/${maxConcurrency}); deferring ${role} to protect upstream 10-session limit`)
    state.activeSessions[sessionId] = { sessionId, role, roundId, worktree, startedAt: new Date().toISOString() }
    return { ok: true, activeCount: current + 1, maxConcurrency, spec }
  })
}

export function releaseSession(dir, { sessionId }) {
  need(typeof sessionId === 'string' && sessionId.trim(), 'sessionId required')
  return withLock(dir, (state) => {
    const existed = Boolean(state.activeSessions[sessionId])
    delete state.activeSessions[sessionId]
    return { ok: true, released: existed, activeCount: Object.keys(state.activeSessions).length }
  })
}

export function claimIssue(dir, { issue, roundId, branch = null, worktree = null, ownerSession = null }) {
  const num = Number(issue)
  need(Number.isSafeInteger(num) && num > 0, 'Valid positive issue number required')
  need(typeof roundId === 'string' && roundId.trim(), 'roundId required')
  const key = String(num)
  return withLock(dir, (state) => {
    const existing = state.claims[key]
    if (existing && existing.status === 'ACTIVE') {
      if (existing.roundId === roundId) return { ok: true, idempotent: true, claim: existing }
      throw new Error(`Issue #${key} already claimed by round ${existing.roundId} (${existing.stage})`)
    }
    const claim = {
      issue: num,
      roundId,
      branch,
      worktree,
      ownerSession,
      stage: 'DEVELOPING',
      status: 'ACTIVE',
      claimedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    state.claims[key] = claim
    return { ok: true, claim }
  })
}

export function releaseClaim(dir, { issue, status = 'DONE', reason = '' }) {
  const key = String(Number(issue))
  need(['DONE', 'RELEASED', 'BLOCKED'].includes(status), `Invalid claim status: ${status}`)
  return withLock(dir, (state) => {
    const existing = state.claims[key]
    need(existing, `No claim found for issue #${key}`)
    existing.status = status
    existing.reason = reason
    existing.updatedAt = new Date().toISOString()
    return { ok: true, claim: existing }
  })
}

export function saveCheckpoint(dir, { key, issue = null, role, stage, branch = null, sha = null, worktree = null, turnsUsed = null, reason = 'handoff', summary, nextStep }) {
  need(typeof key === 'string' && key.trim(), 'Checkpoint key required (e.g. issue-8 or baseline)')
  need(ROLES.includes(role), `Unknown role: ${role}`)
  need(typeof summary === 'string' && summary.trim(), 'Checkpoint summary required')
  need(typeof nextStep === 'string' && nextStep.trim(), 'Checkpoint nextStep required')
  const entry = {
    schemaVersion: 1,
    key,
    issue: issue ? Number(issue) : null,
    role,
    stage: stage || 'IN_PROGRESS',
    branch,
    sha,
    worktree,
    turnsUsed: turnsUsed !== null && turnsUsed !== undefined ? Number(turnsUsed) : null,
    reason,
    summary: summary.trim(),
    nextStep: nextStep.trim(),
    savedAt: new Date().toISOString(),
    resumeSpec: launchSpec(),
  }
  const saved = withLock(dir, (state) => {
    state.checkpoints[key] = entry
    if (issue && state.claims[String(Number(issue))]) {
      state.claims[String(Number(issue))].stage = entry.stage
      state.claims[String(Number(issue))].branch = branch || state.claims[String(Number(issue))].branch
      state.claims[String(Number(issue))].updatedAt = entry.savedAt
    }
    return entry
  })
  if (worktree && fs.existsSync(worktree)) {
    writeAtomic(path.join(worktree, '.loop-checkpoint.json'), saved)
  }
  return { ok: true, checkpoint: saved }
}

export function recordOpenFinding(dir, { fingerprint, title, issue = null, roundId, status = 'REPORTED' }) {
  need(typeof fingerprint === 'string' && fingerprint.trim(), 'fingerprint required')
  need(typeof title === 'string' && title.trim(), 'title required')
  const fp = fingerprint.trim().toLowerCase()
  return withLock(dir, (state) => {
    const existing = state.openDedupe[fp]
    if (existing) return { duplicate: true, existing }
    const entry = { fingerprint: fp, title: title.trim(), issue: issue ? Number(issue) : null, roundId: roundId || null, status, recordedAt: new Date().toISOString() }
    state.openDedupe[fp] = entry
    return { duplicate: false, entry }
  })
}

// Monotonic candidate event-digest prefix guard (anti-fork / anti-truncation seam for canonical release-candidate.mjs).
export function recordCandidateGate(state, { envelope, phase, validated }) {
  need(envelope?.candidate?.payload?.id && validated?.id === envelope.candidate.payload.id, 'Candidate identity mismatch')
  need(PHASE_RANK[phase], `Invalid candidate phase: ${phase}`)
  const id = validated.id
  const digests = (envelope.events || []).map(e => digest(e))
  const existing = state.candidates[id]
  if (existing) {
    need(existing.canaryVersion === envelope.candidate.payload.canaryVersion && existing.prodSha === validated.prodSha && existing.testedTree === validated.testedTree, 'Candidate identity drift rejected')
    need(PHASE_RANK[phase] >= PHASE_RANK[existing.phase], 'Cannot move candidate phase backward')
    need(digests.length >= existing.eventDigests.length, 'Candidate event history truncation rejected')
    for (let i = 0; i < existing.eventDigests.length; i++) {
      need(digests[i] === existing.eventDigests[i], 'Candidate event history fork rejected')
    }
  }
  const record = {
    id,
    canaryVersion: envelope.candidate.payload.canaryVersion,
    formalVersion: envelope.candidate.payload.formalVersion,
    prodSha: validated.prodSha,
    testedTree: validated.testedTree,
    phase,
    status: phase === 'close' && validated.closeReady ? 'DELIVERED' : 'ACTIVE',
    eventDigests: digests,
    updatedAt: new Date().toISOString(),
  }
  state.candidates[id] = record
  state.candidate = record
  return state
}

function countLiveOrcaWorkers() {
  if (!fs.existsSync(ORCA)) return 0
  const res = spawnSync(ORCA, ['orchestration', 'worker-list', '--json'], { encoding: 'utf8', timeout: 10000, shell: false, windowsHide: true })
  if (res.status !== 0) return 0
  try {
    const parsed = JSON.parse(res.stdout)
    const rows = parsed?.result?.workers || parsed?.workers || []
    return rows.filter(w => w.liveness === 'live' || w.activity === 'working').length
  } catch { return 0 }
}

function parseFlags(args) {
  const out = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    if (args[i + 1] && !args[i + 1].startsWith('--')) { out[key] = args[++i] }
    else out[key] = true
  }
  return out
}

const HELP = `Orca Loop v4 lightweight coordinator (GitHub is truth; local dir holds minimal locks/checkpoints)
node scripts/loop/v4.mjs <command> [--dir DIR] [options]
Commands:
  status                               Show active claims, concurrency usage (<=6), checkpoints & candidate
  guard --role ROLE --round R --session ID [--release]
                                       Enforce <=6 concurrent sessions & return pinned codex/gpt-6.1-sol/xhigh spec
  claim --issue N --round R [--branch B] [--worktree W] [--session ID]
  unclaim --issue N [--status DONE|RELEASED|BLOCKED] [--reason TEXT]
  checkpoint --key K --role ROLE --stage S --summary TEXT --next TEXT [--issue N] [--branch B] [--sha SHA] [--worktree W] [--turns N] [--reason R]
  dedupe --fingerprint FP --title T [--issue N] [--round R]
  env-check                            Verify 14-var magpie Library presence (names/booleans only)
  release-verify --state FILE --phase canary|probe|stable|close`

export async function main(argv) {
  const [cmd, ...rest] = argv
  if (!cmd || cmd === '--help' || cmd === '-h') return { help: HELP, defaults: EXECUTION_DEFAULTS }
  const flags = parseFlags(rest)
  const dir = path.resolve(flags.dir || DEFAULT_DIR)

  if (cmd === 'status') {
    const state = readState(dir)
    const activeClaims = Object.values(state.claims).filter(c => c.status === 'ACTIVE')
    return {
      dir,
      schemaVersion: state.schemaVersion,
      updatedAt: state.updatedAt,
      defaults: EXECUTION_DEFAULTS,
      activeSessions: Object.values(state.activeSessions),
      liveOrcaWorkers: flags.offline ? 0 : countLiveOrcaWorkers(),
      activeClaims,
      checkpoints: state.checkpoints,
      openDedupeCount: Object.keys(state.openDedupe).length,
      candidate: state.candidate,
    }
  }
  if (cmd === 'guard') {
    if (flags.release) return releaseSession(dir, { sessionId: flags.session })
    const live = flags.offline ? 0 : countLiveOrcaWorkers()
    return acquireSession(dir, { sessionId: flags.session, role: flags.role, roundId: flags.round, worktree: flags.worktree || null, externalActive: live })
  }
  if (cmd === 'claim') return claimIssue(dir, { issue: flags.issue, roundId: flags.round, branch: flags.branch || null, worktree: flags.worktree || null, ownerSession: flags.session || null })
  if (cmd === 'unclaim') return releaseClaim(dir, { issue: flags.issue, status: flags.status || 'DONE', reason: flags.reason || '' })
  if (cmd === 'checkpoint') return saveCheckpoint(dir, { key: flags.key, issue: flags.issue, role: flags.role, stage: flags.stage, branch: flags.branch || null, sha: flags.sha || null, worktree: flags.worktree || null, turnsUsed: flags.turns ?? null, reason: flags.reason || 'handoff', summary: flags.summary, nextStep: flags.next })
  if (cmd === 'dedupe') return recordOpenFinding(dir, { fingerprint: flags.fingerprint, title: flags.title, issue: flags.issue, roundId: flags.round })
  if (cmd === 'env-check') return { repo: REPO, names: diagnostics(loadLibrary()), releaseTrustedKeysPresent: Boolean(process.env.RELEASE_TRUSTED_KEYS) }
  if (cmd === 'release-verify') {
    need(flags.state && flags.phase, 'release-verify requires --state FILE --phase PHASE')
    const values = loadLibrary()
    const res = spawnSync(process.execPath, [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../release-candidate-cli.mjs'), 'verify-state', '--state', flags.state, '--phase', flags.phase], {
      env: childEnvironment(values, ['GH_TOKEN', 'RELEASE_TRUSTED_KEYS']),
      encoding: 'utf8',
      timeout: 180000,
      shell: false,
      windowsHide: true,
    })
    need(!res.error && res.status === 0, `Canonical release verify-state failed (exit ${res.status ?? 'unknown'})`)
    return JSON.parse(res.stdout)
  }
  throw new Error(`Unknown Loop v4 command: ${cmd}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2)) }
  catch (err) { console.error(JSON.stringify({ error: err.message })); process.exitCode = 1 }
}
