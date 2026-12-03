import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { PROJECT, REPO, REPO_ID, ROLES, ROLE_BOTS, AUTOMATIONS, PROMOTION_PRS, REQUIRED_CHECKS, need, identity, sha, digest, fixesIssue, validateCI, validateReport, validateNativeBinding, validateInterruption, releaseDispatchIdentity, assertGitHubBody, validateSendFailure } from './protocol.mjs'

export const DEFAULT_DIR = 'C:/Users/15146/loop/dsh-paper-workbench/runtime'
// The role send times out after 30 s; a marked question still missing from every candidate role chat this long after
// start is treated as never delivered.
export const ROLE_SEND_SETTLE_MS = 30 * 60 * 1000
export function initial(config) {
  need(config.project === PROJECT && config.repoId === REPO_ID, 'Wrong registered project')
  need(ROLES.every(r => config.roles?.[r]?.id === ROLE_BOTS[r].id && config.roles[r].name === ROLE_BOTS[r].name), 'Registered six role bot IDs/names required')
  need(config.automations?.Open === AUTOMATIONS.Open && config.automations?.Close === AUTOMATIONS.Close, 'Registered Open/Close automation IDs required')
  need(config.source === 'C:/Users/15146/Job Coding/dsh-paper-workbench', 'Only the registered source checkout is allowed')
  return { schemaVersion: 1, revision: 0, config: { ...config, requiredChecks: REQUIRED_CHECKS }, rounds: {}, events: {}, runs: {}, issues: {}, reports: {}, intents: {}, outbox: {}, candidates: {}, candidate: null, baseline: null, pendingRelease: null, serialOperation: null }
}
export function read(dir) {
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
  need(state.schemaVersion === 1 && Number.isSafeInteger(state.revision), 'Unknown/corrupt runtime schema')
  need(state.config.project === PROJECT && state.config.repoId === REPO_ID, 'Wrong state project')
  return state
}
function lock(dir) {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'lock.json')
  let fd
  try { fd = fs.openSync(file, 'wx', 0o600) } catch (e) { if (e.code === 'EEXIST') throw new Error('LOCK_BUSY: inspect holder; explicit recover only'); throw e }
  const owner = { pid: process.pid, host: os.hostname(), nonce: randomUUID(), createdAt: new Date().toISOString() }
  fs.writeFileSync(fd, JSON.stringify(owner)); fs.fsyncSync(fd); fs.closeSync(fd)
  return () => { need(JSON.parse(fs.readFileSync(file, 'utf8')).nonce === owner.nonce, 'Lock ownership lost'); fs.unlinkSync(file) }
}
function atomic(dir, state) {
  const target = path.join(dir, 'state.json'), temp = path.join(dir, `state-${randomUUID()}.tmp`)
  const fd = fs.openSync(temp, 'wx', 0o600)
  try { fs.writeFileSync(fd, JSON.stringify(state, null, 2) + '\n'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(temp, target)
}
export function transaction(dir, expected, command, input) {
  const release = lock(dir)
  try {
    if (command === 'init') {
      need(!fs.existsSync(path.join(dir, 'state.json')), 'Already initialized')
      const state = initial(input); atomic(dir, state); return state
    }
    const state = read(dir)
    need(Number.isSafeInteger(expected) && state.revision === expected, `CAS_CONFLICT: actual revision ${state.revision}`)
    const next = transition(state, command, input)
    if (JSON.stringify(next) !== JSON.stringify(state)) { next.revision = state.revision + 1; atomic(dir, next) }
    return next
  } finally { release() }
}
export function recover(dir) {
  const guard = path.join(dir, 'recovery.lock')
  let fd
  try { fd = fs.openSync(guard, 'wx', 0o600) } catch { throw new Error('Recovery already active or uncertain; inspect recovery.lock') }
  fs.closeSync(fd)
  try {
    const file = path.join(dir, 'lock.json'), raw = fs.readFileSync(file, 'utf8'), holder = JSON.parse(raw)
    need(holder.host === os.hostname() && Number.isInteger(holder.pid) && holder.nonce, 'Unknown holder; manual liveness investigation required')
    let dead = false
    try { process.kill(holder.pid, 0) } catch (e) { need(e.code === 'ESRCH', 'Holder liveness unknown'); dead = true }
    need(dead, 'Holder still alive; timestamp/TTL never authorizes recovery')
    need(fs.readFileSync(file, 'utf8') === raw, 'Holder changed during recovery')
    fs.renameSync(file, path.join(dir, `recovered-${holder.nonce.replace(/[^\w-]/g, '')}.json`))
    // Never replay an external write. Its durable RUNNING intent still fences successors.
    const state = read(dir)
    return { recovered: true, revision: state.revision, reconcileRequired: Object.values(state.intents).filter(i => ['RUNNING', 'UNKNOWN'].includes(i.status)).map(i => i.id) }
  } finally { fs.unlinkSync(guard) }
}
function round(state, id) { const r = state.rounds[id]; need(r, 'Unknown round'); return r }
function issue(state, id) { const i = state.issues[String(id)]; need(i, 'Unknown issue owner'); return i }
function assignmentKey(a) { return `${a.role}:${a.attempt}` }
function work(state, input) { return input.baseline ? state.baseline : issue(state, input.issue) }
function addOutbox(state, id, payload) { state.outbox[id] = { id, status: 'PENDING', payload } }
export function assignmentRecoveryGate(state, input) {
  const r = round(state, input.roundId), w = work(state, input), a = w?.assignments[assignmentKey(input)]
  need(r.type === 'Close' && state.rounds[w.roundId]?.runId === w.ownerRunId && state.rounds[w.roundId]?.type === 'Close' && a && a.runId === r.runId && a.roundId === r.roundId && a.dispatchId === input.dispatchId && a.role.startsWith('close-'), 'Recovery must name the exact persisted Close assignment and owner')
  validateNativeBinding(a)
  need(['RUNNING', 'INTERRUPTED'].includes(a.status), 'Only running or already interrupted assignment can recover')
  if (a.status === 'INTERRUPTED') return a
  need(w.attempts[a.role] === a.attempt && w.roleAttempts[a.role] === a.attempt && !Object.values(w.assignments).some(other => other !== a && other.role === a.role && other.status === 'RUNNING'), 'Recovery cannot skip a superseded assignment')
  const task = w.roleTasks[assignmentKey(a)]
  need(task?.taskId === a.questionTaskId && task.chatId === a.chatId && task.botId === a.botId && !task.interrupted && !task.absent, 'Recovery role question binding mismatch')
  need(!state.serialOperation && (!state.pendingRelease || state.pendingRelease.status === 'DONE') && !Object.values(state.intents).some(op => op.kind === 'release' && ['RUNNING', 'UNKNOWN', 'WAITING'].includes(op.status)), 'Unresolved release/merge effects block assignment recovery')
  return a
}
function mainSyncGate(state, op, w) {
  need(state.candidate?.id === op.candidateId && state.candidate.prodSha === op.headSha && state.candidate.testedTree === op.headTree && state.candidate.gate?.phase === 'stable' && state.candidate.gate.revision === op.gateRevision && state.candidate.gate.evidence?.stable, 'Canonical confirmed stable candidate gate required for main sync')
  need(state.candidate.baseline === (op.baseline === true) && (op.baseline || state.candidate.issue === op.issue) && w.prod?.sha === op.headSha, 'Main sync candidate owner/head mismatch')
  need(!state.pendingRelease || (state.pendingRelease.phase === 'stable' && state.pendingRelease.status === 'DONE' && state.pendingRelease.candidateId === op.candidateId), 'Unresolved release/rollback operation blocks main sync')
}
function operationKey(input) { return digest({ roundId: input.roundId, issue: input.issue, kind: input.kind, role: input.role, attempt: input.attempt, headSha: input.headSha, candidateId: input.candidateId, phase: input.phase, operationKey: input.operationKey, ...(PROMOTION_PRS[input.kind] ? { baseRef: input.baseRef, baseSha: input.baseSha, headRef: input.headRef, headTree: input.headTree, baseTree: input.baseTree } : {}), ...(input.kind === 'issue-create' ? { payloadDigest: digest({ snapshotDigest: input.snapshotDigest, inventoryDigest: input.inventoryDigest, findings: input.findings, sourceReports: input.sourceReports, title: input.title, body: input.body }) } : {}) }) }
function normalized(value) { return value.trim().replace(/\s+/g, ' ').toLowerCase() }
function unique(values) { return [...new Map(values.map(value => [digest(value), value])).values()] }
export function issueCreationPayload(state, roundId) {
  const r = round(state, roundId)
  const sourceReports = ['open-a', 'open-b'].map(role => {
    const report = r.results[role]
    need(report?.verdict === 'PASS' && report.roundId === r.roundId && report.runId === r.runId && report.testedSha === r.snapshot.sha && report.testedTree === r.snapshot.tree, 'Both verified Open reports required at exact snapshot')
    const records = Object.values(state.reports).filter(record => digest(record.report) === digest(report))
    need(records.length === 1, 'Persisted verified Open report missing or ambiguous')
    const record = records[0], assignment = r.assignments[assignmentKey(report)]
    need(assignment?.status === 'SETTLED' && record.digest === digest({ report: record.report, receipt: record.receipt }), 'Verified Open report digest/assignment changed')
    validateReport(record.report, assignment, record.receipt)
    return record
  })
  const groups = []
  for (const source of sourceReports) source.report.findings.forEach((finding, findingIndex) => {
    need(normalized(finding.fingerprint) && normalized(finding.title), 'Finding fingerprint/title required')
    const member = { messageId: source.receipt.messageId, reportDigest: digest(source.report), findingIndex, finding }
    const matches = groups.filter(group => group.some(s => normalized(s.finding.fingerprint) === normalized(finding.fingerprint) || normalized(s.finding.title) === normalized(finding.title)))
    const combined = [...matches.flat(), member]
    for (const group of matches) groups.splice(groups.indexOf(group), 1)
    groups.push(combined)
  })
  const findings = groups.map(sources => ({ fingerprint: sources[0].finding.fingerprint, title: sources[0].finding.title, fingerprints: unique(sources.map(s => s.finding.fingerprint)), titles: unique(sources.map(s => s.finding.title)), evidence: unique(sources.flatMap(s => s.finding.evidence)), relatedIssueNumbers: unique(sources.flatMap(s => s.finding.relatedIssueNumbers || [])), sources: sources.map(({ finding, ...ref }) => ({ ...ref, findingDigest: digest(finding) })) }))
  need(findings.length, 'Open findings required')
  const existing = r.snapshot.inventory.issues.filter(i => i.state === 'open')
  need(findings.every(f => !f.relatedIssueNumbers.some(n => existing.some(i => i.number === n)) && !f.titles.some(t => existing.some(i => normalized(i.title) === normalized(t)))), 'Finding already tracked by an existing open issue')
  const snapshotDigest = digest(r.snapshot), inventoryDigest = digest(r.snapshot.inventory)
  const title = `[Loop ${r.roundId}] ${findings.length} finding${findings.length === 1 ? '' : 's'}`
  const provenance = sourceReports.map(record => ({ role: record.report.role, receipt: record.receipt, reportDigest: digest(record.report), digest: record.digest }))
  const snapshot = { sha: r.snapshot.sha, tree: r.snapshot.tree, snapshotDigest, inventoryDigest }
  const body = `Verified Open findings and native report provenance (full reports retained in runtime state.reports)\n\n\`\`\`json\n${JSON.stringify({ snapshot, findings, sourceReports: provenance }, null, 2)}\n\`\`\``
  return { snapshotDigest, inventoryDigest, findings, sourceReports: provenance, title, body }
}
export function preparedIssueRefreshGate(state, op, input) {
  need(op?.kind === 'issue-create' && op.status === 'PREPARED' && !Object.hasOwn(op, 'startedAt') && (!op.observation || op.observation.status === 'ABSENT'), 'Only never-started PREPARED issue-create may refresh; RUNNING/UNKNOWN/DONE are fenced')
  need(Object.keys(input).every(key => ['id', 'refreshPrepared', 'expectedKey', 'observation'].includes(key)), 'Unknown prepared refresh input field')
  const r = round(state, op.roundId)
  need(r.type === 'Open' && op.actor === 'leader' && op.ownerRunId === r.runId && !r.issueCreated, 'Open leader owner required; round already created an issue')
  need(Object.values(state.intents).filter(i => i.roundId === op.roundId && i.kind === 'issue-create').length === 1, 'Exactly one combined issue slot required')
  need(/^[a-f0-9]{64}$/.test(input.expectedKey || '') && op.marker === `<!-- orca-loop:${op.key} -->`, 'Expected old operation key/marker required')
  const replay = op.preparedRefresh?.previousKey === input.expectedKey
  need(op.key === input.expectedKey || replay, 'Prepared issue expectedKey differs from persisted key')
  return replay
}
export function operationGate(state, op) {
  const r = round(state, op.roundId)
  if (op.kind === 'role-question') {
    need(op.actor === 'leader' && ROLES.includes(op.role) && op.role !== 'leader', 'Only leader may ask a configured role')
    need(op.fromSessionId && op.fromSessionId === r.leaderSessionId, 'Question must originate from this round leader chat')
    if (r.type === 'Open') need(['open-a', 'open-b'].includes(op.role), 'Only Open research roles may run on Open')
    else { const w = work(state, op); need(w, 'Close role requires a claimed issue/baseline'); need(op.role === 'close-dev' || (op.role === 'close-qa' && ['FEATURE_QA', 'CANDIDATE_QA', 'BASELINE_QA'].includes(w.stage)) || (op.role === 'close-release' && ['PROD_READY', 'CANDIDATE_QA_PASS', 'MAIN_SYNCED'].includes(w.stage)), 'Close role not ready for this stage') }
    const w = r.type === 'Open' ? r : work(state, op)
    need(op.attempt === (w.roleAttempts?.[op.role] || 0) + 1, 'Role question attempt must advance exactly once')
    const priorAttempt = w.roleAttempts?.[op.role] || 0
    if (priorAttempt) need(w.roleTasks[`${op.role}:${priorAttempt}`]?.closed === true || ['SETTLED', 'INTERRUPTED'].includes(w.assignments[`${op.role}:${priorAttempt}`]?.status), 'Prior role question unassigned or worker not settled')
    need(!Object.values(state.intents).some(x => x.id !== op.id && x.roundId === op.roundId && x.kind === 'role-question' && x.role === op.role && x.attempt === op.attempt), 'Role question already issued; reconcile its marker')
    return
  }
  if (op.kind === 'issue-create' || op.kind === 'feature-pr' || PROMOTION_PRS[op.kind]) {
    assertGitHubBody({ ...op, marker: op.marker || `<!-- orca-loop:${operationKey(op)} -->` })
  }
  if (op.kind === 'issue-create') {
    need(r.type === 'Open' && op.actor === 'leader', 'Only Open leader may create issue')
    need(!r.issueCreated, 'Round already created one issue')
    const payload = issueCreationPayload(state, op.roundId)
    for (const key of Object.keys(payload)) need(digest(payload[key]) === digest(op[key]), `Issue payload differs from verified reports: ${key}`)
    if (op.key) need(op.key === operationKey(op) && op.marker === `<!-- orca-loop:${op.key} -->`, 'Immutable issue operation key/marker mismatch')
    return
  }
  if (['release', 'close-issue'].includes(op.kind)) {
    if (op.kind === 'release' && ['qa', 'canary'].includes(op.phase)) {
      const w = work(state, op)
      need(w && (op.baseline === true ? w === state.baseline : round(state, op.roundId).type === 'Close'), 'Release must belong to the baseline or a Close issue')
      need(op.headSha === w.prod?.sha && /^[a-f0-9]{40}$/.test(op.headSha || ''), 'Release must bind the exact promoted prod SHA')
      if (op.phase === 'qa') {
        need(op.baseline === true ? w.stage === 'CANDIDATE_QA_PASS' : w.stage === 'PROD_READY', 'Release QA requires independent QA and promoted prod')
      } else {
        need(w.releaseQa?.status === 'success' && String(w.releaseQa.runId) === String(op.qaRun) && w.releaseQa.sha === op.headSha, 'Canary requires the exact confirmed native QA workflow run')
        need(/^(0|[1-9]\d*)$/.test(op.canaryNumber || '') && /^\d+$/.test(String(op.qaRun || '')), 'Canary number and signed QA run required')
      }
      return
    }
    const gatePhase = op.phase === 'verify-close' ? 'close' : op.phase === 'rollback' ? 'stable' : op.phase
    need(state.candidate && state.candidate.gate?.phase === gatePhase, 'Canonical candidate gate required')
    need(op.candidateId === state.candidate.id && op.headSha === state.candidate.prodSha, 'Candidate identity mismatch')
    need(op.gateRevision === state.candidate.gate.revision, 'Stale candidate gate')
    return
  }
  const w = work(state, op)
  need(w && r.type === 'Close', 'Close issue or baseline required')
  if (PROMOTION_PRS[op.kind]) {
    const spec = PROMOTION_PRS[op.kind], target = w[spec.headRef]
    need(w.roundId === op.roundId && w.ownerRunId === r.runId, 'Promotion must belong to the original Close owner')
    if (spec.baseRef === 'main') mainSyncGate(state, op, w)
    else need(!state.pendingRelease && (!state.candidate || ['DELIVERED', 'FAILED'].includes(state.candidate.status)), 'Pending release/candidate blocks promotion PR creation')
    need((w.stage === spec.stage || (op.baseline && spec.baseRef === 'main' && w.stage === 'CANDIDATE_QA_PASS')) && op.headRef === spec.headRef && op.baseRef === spec.baseRef && op.headSha === target?.sha && op.headTree === target?.tree, 'Promotion exact source head/tree/base or QA stage mismatch')
    need(w.qa?.verdict === 'PASS' && w.qa.testedTree === op.headTree && (spec.baseRef !== 'prod' || w.qa.testedSha === op.headSha), 'Independent actual candidate QA tree/head required for promotion')
    sha(op.baseSha); sha(op.baseTree)
    validateCI(op.ci, op.headSha, op.headTree)
    need(!Object.values(state.intents).some(x => x.id !== op.id && x.issue === op.issue && x.kind === op.kind && (x.headSha === op.headSha || !Object.values(state.intents).some(m => m.creationIntentId === x.id && m.status === 'DONE'))), 'Promotion PR creation already exists; reconcile the persisted operation')
    if (op.key) need(op.key === operationKey(op) && op.marker === `<!-- orca-loop:${op.key} -->`, 'Promotion operation key/marker identity changed')
    return
  }
  if (op.kind === 'feature-pr') need(w.stage === 'FEATURE_QA_PASS' && op.headSha === w.feature.sha && op.headTree === w.feature.tree, 'Independent feature QA gate required')
  else if (op.kind === 'merge-feature') need(w.stage === 'FEATURE_QA_PASS' && op.headSha === w.feature.sha && op.headTree === w.feature.tree, 'Feature head changed or QA missing')
  else if (op.kind === 'promote-test') {
    need(!state.pendingRelease, 'A release operation must reconcile before test/prod promotion')
    need(!state.candidate || ['DELIVERED', 'FAILED'].includes(state.candidate.status), 'Pending candidate serializes test/prod promotion')
    need(w.stage === 'DEV_MERGED' && op.headSha === w.dev.sha && op.headTree === w.dev.tree, 'Actual dev head required')
  }
  else if (op.kind === 'promote-prod') {
    need(!state.pendingRelease, 'A release operation must reconcile before test/prod promotion')
    need(!state.candidate || ['DELIVERED', 'FAILED'].includes(state.candidate.status), 'Pending candidate serializes test/prod promotion')
    need(w.stage === 'CANDIDATE_QA_PASS' && op.headSha === w.test.sha && op.headTree === w.test.tree, 'Actual candidate QA required')
    const failed = state.candidate?.status === 'FAILED', record = failed && state.candidates?.[state.candidate.id]
    const safelyFailed = failed && !state.pendingRelease && ['unhealthy', 'gap'].includes(record?.gate?.health) && !record.gate.stableIntent && !record.gate.stable && !record.gate.rollbackIntent && !record.gate.rolledBack
    need(!state.candidate || state.candidate.status === 'DELIVERED' || safelyFailed, 'Pending candidate serializes test/prod promotion')
  } else if (op.kind === 'promote-main') { mainSyncGate(state, op, w); need(w.stage === 'PROD_READY' || (op.baseline && w.stage === 'CANDIDATE_QA_PASS'), 'Main sync requires the current published prod') }
  else throw new Error('Unsupported external operation')
  if (['merge-feature', 'promote-test', 'promote-prod', 'promote-main'].includes(op.kind)) need(Number.isSafeInteger(op.pr) && op.pr > 0, 'Native PR number required before preparing merge')
  if (['promote-test', 'promote-prod', 'promote-main'].includes(op.kind)) {
    const created = state.intents[op.creationIntentId]
    need(created?.kind === `${op.kind}-pr` && created.status === 'DONE' && created.roundId === op.roundId && created.issue === op.issue && created.observation.pr === op.pr && created.headSha === op.headSha && created.headTree === op.headTree && created.baseSha === op.baseSha, 'Promotion merge must bind the exact recovered creation PR')
  }
}
export function transition(previous, command, input = {}) {
  const state = structuredClone(previous)
  if (command === 'trigger') {
    for (const key of ['eventId', 'automationId', 'runId', 'roundId']) identity(input[key], key)
    need(['Open', 'Close'].includes(input.type), 'Exactly Open/Close entrypoints')
    need(input.automationId === state.config.automations[input.type], 'Unknown automation ID/type')
    const key = `${input.automationId}:${input.eventId}`
    if (state.events[key]) { need(state.events[key] === digest(input), 'Conflicting duplicate trigger'); return previous }
    need(!state.rounds[input.roundId] && !state.runs[input.runId], 'Round/run already used')
    identity(input.leaderSessionId, 'leader fresh chat')
    need(!Object.values(state.rounds).some(r => r.leaderSessionId === input.leaderSessionId), 'Leader fresh chat already used by another round')
    const launch = input.leaderObservation
    need(launch?.chatId === input.leaderSessionId && launch.botId === state.config.roles.leader.id && launch.type === input.type && launch.automationId === input.automationId && /^[a-f0-9]{64}$/.test(launch.messageDigest || '') && launch.marker === `orca-loop/launch/v1:${input.automationId}:${input.type}`, 'Native fresh leader launch binding required')
    const proof = launch.historyProof, native = launch.automationLaunch
    need(proof && typeof proof.limited === 'boolean' && Number.isSafeInteger(proof.entryCount) && proof.entryCount > 0 && proof.entryCount < 100 && Number.isSafeInteger(proof.shortenedTools) && proof.shortenedTools >= 0 && proof.shortenedTools < proof.entryCount && (proof.limited ? proof.shortenedTools > 0 : proof.shortenedTools === 0), 'Native initial history completeness proof required')
    identity(native?.executionId, 'automation execution')
    const outputValid = native.outputComplete === true && native.outputPending === false || native.outputComplete === false && native.outputPending === true && ['dispatched', 'running'].includes(native.status)
    need(native.automationId === input.automationId && native.chatId === input.leaderSessionId && native.botId === launch.botId && native.marker === launch.marker && ['manual', 'scheduled'].includes(native.trigger) && ['dispatched', 'running', 'completed'].includes(native.status) && outputValid && /^[a-f0-9]{64}$/.test(native.promptDigest || '') && native.createdAt > 0 && native.startedAt >= native.createdAt && native.dispatchedAt >= native.startedAt && native.launchedAt >= native.dispatchedAt, 'Native automation execution/launch binding mismatch')
    need(input.eventId === input.leaderSessionId && input.runId === `run-${input.leaderSessionId}` && input.roundId === `round-${input.leaderSessionId}`, 'Event/run/round must derive from the exact native fresh chat')
    sha(input.snapshot?.sha); sha(input.snapshot?.tree)
    need(Array.isArray(input.snapshot.inventory?.issues) && Array.isArray(input.snapshot.inventory?.prs), 'Pinned issue/PR inventory required')
    state.events[key] = digest(input)
    state.runs[input.runId] = input.roundId
    state.rounds[input.roundId] = { ...input, issue: null, results: {}, assignments: {}, roleTasks: {}, status: 'ACTIVE' }
  } else if (command === 'claim') {
    const r = round(state, input.roundId)
    need(r.type === 'Close' && r.issue === null, 'Close round may claim at most one new issue')
    need(Number.isSafeInteger(input.issue) && input.issue > 0, 'Invalid issue number')
    need(input.nativeIssue?.status === 'PRESENT' && input.nativeIssue.issue === input.issue && input.nativeIssue.evidence, 'Native open issue observation required before claim')
    need(!state.issues[String(input.issue)], 'Issue already has an owner; resume it')
    const eligible = input.nativeIssue.eligibility
    need(input.nativeIssue.eligible === true && eligible?.complete === true && eligible.repo === REPO && eligible.issue === input.issue && eligible.roundId === r.roundId && eligible.runId === r.runId && eligible.revision === state.revision && eligible.snapshotDigest === digest(r.snapshot), 'Complete native eligibility identity/revision/snapshot required')
    need(eligible.issueState === 'OPEN' && Array.isArray(eligible.labels) && eligible.labels.every(l => typeof l === 'string' && !['blocked', 'loop:blocked'].includes(l.trim().toLowerCase())) && Array.isArray(eligible.fixingPrs) && !eligible.fixingPrs.length, 'Blocked issue or active fixing PR is not eligible for a new claim')
    need(eligible.inventoryComplete === true && Array.isArray(eligible.openPrInventory) && eligible.openPrInventory.every(pr => pr.repo === REPO && /^[a-f0-9]{40}$/.test(pr.headRefOid || '') && typeof pr.body === 'string' && !fixesIssue(pr.body, input.issue) && !Object.values(state.intents).some(op => op.kind === 'feature-pr' && op.issue === input.issue && op.marker && pr.body.includes(op.marker))), 'Complete native fixing PR eligibility inventory required')
    r.issue = input.issue
    state.issues[String(input.issue)] = { issue: input.issue, roundId: r.roundId, ownerRunId: r.runId, claimObservation: input.nativeIssue, stage: 'DEVELOPING', roleTasks: {}, assignments: {}, attempts: {}, feature: null, dev: null, test: null, prod: null, qa: null }
  } else if (command === 'baseline') {
    need(!state.baseline, 'Baseline already initialized; resume it')
    const r = round(state, input.roundId); need(r.type === 'Close', 'Baseline requires Close round')
    sha(input.sha); sha(input.tree)
    state.baseline = { baseline: true, roundId: r.roundId, ownerRunId: r.runId, stage: 'BASELINE_QA', prod: { sha: input.sha, tree: input.tree }, roleTasks: {}, assignments: {}, attempts: {}, qa: null }
  } else if (command === 'assign') {
    const r = round(state, input.roundId)
    need(input.runId === r.runId && ROLES.includes(input.role) && input.role !== 'leader', 'Assignment run/role mismatch')
    for (const key of ['taskId', 'dispatchId', 'workerId', 'chatId']) identity(input[key], key)
    sha(input.testedSha); sha(input.testedTree)
    const open = input.role.startsWith('open-')
    const w = open ? r : work(state, input)
    need(w && (open ? r.type === 'Open' : r.type === 'Close'), 'Assignment round mismatch')
    w.attempts ||= {}
    const previousAttempt = w.attempts[input.role] || 0
    need(Number.isSafeInteger(input.attempt) && input.attempt > previousAttempt && input.attempt === w.roleAttempts?.[input.role], 'Assignment attempt must match the exact native question attempt')
    for (let attempt = previousAttempt + 1; attempt < input.attempt; attempt++) need(w.roleTasks[`${input.role}:${attempt}`]?.closed === true, 'Assignment attempt may only skip a natively closed unassigned question')
    need(!Object.values(w.assignments).some(a => a.role === input.role && a.status === 'RUNNING'), 'Prior assignment unsettled')
    if (open) {
      const task = r.roleTasks[`${input.role}:${input.attempt}`], bot = state.config.roles[input.role]
      need(task?.closed !== true, 'Role question chat is closed; request a fresh question')
      need(task && task.attempt === input.attempt && input.taskId === task.taskId && input.dispatchId === task.dispatchId && input.botId === bot.id && input.workerId === bot.id && input.chatId === task.chatId, 'Open role question/chat identity mismatch')
      need(input.testedSha === r.snapshot.sha && input.testedTree === r.snapshot.tree, 'Open snapshot mismatch')
    } else {
      const task = w.roleTasks?.[`${input.role}:${input.attempt}`], bot = state.config.roles[input.role]
      need(task?.closed !== true, 'Role question chat is closed; request a fresh question')
      identity(input.questionTaskId, 'questionTaskId')
      need(task && task.attempt === input.attempt && input.questionTaskId === task.taskId && input.botId === bot.id && input.chatId === task.chatId, 'Close role bot question/chat identity mismatch')
    }
    if (input.role === 'close-dev') need(w.stage === 'DEVELOPING', 'Development not ready; explicitly resume blocker')
    if (input.role === 'close-qa') {
      need(['FEATURE_QA', 'CANDIDATE_QA', 'BASELINE_QA'].includes(w.stage), 'QA stage not ready')
      need(!Object.values(w.assignments).some(a => a.role === 'close-dev' && (a.workerId === input.workerId || a.chatId === input.chatId)), 'QA must be independent')
      const target = w.stage === 'FEATURE_QA' ? w.feature : w.stage === 'BASELINE_QA' ? w.prod : w.test
      need(input.testedSha === target.sha && input.testedTree === target.tree, 'QA target mismatch')
    }
    if (!open) validateNativeBinding(input)
    w.attempts[input.role] = input.attempt
    w.assignments[assignmentKey(input)] = { ...input, status: 'RUNNING' }
  } else if (command === 'recover-assignment') {
    const a = assignmentRecoveryGate(state, input)
    if (a.status === 'INTERRUPTED') { need(digest(input.observation) === digest(a.interruption), 'Conflicting interruption replay'); return previous }
    validateInterruption(a, input.observation)
    a.status = 'INTERRUPTED'; a.interruption = input.observation
    work(state, input).roleTasks[assignmentKey(a)].interrupted = true
  } else if (command === 'report') {
    const { report, receipt } = input, r = round(state, report.roundId)
    const w = report.role.startsWith('open-') ? r : work(state, report)
    const a = w?.assignments[assignmentKey(report)]
    need(a, 'Unknown assignment')
    validateReport(report, a, receipt)
    const hash = digest({ report, receipt })
    if (state.reports[receipt.messageId]) { need(state.reports[receipt.messageId].digest === hash, 'Conflicting report replay'); return previous }
    need(a.status === 'RUNNING' && w.attempts[report.role] === report.attempt, 'Late/obsolete report')
    a.status = 'SETTLED'; state.reports[receipt.messageId] = { digest: hash, report, receipt }
    if (report.role.startsWith('open-')) r.results[report.role] = report
    else if (report.verdict === 'BLOCKED') { w.resumeStage = w.stage; w.stage = 'BLOCKED'; w.blocker = report.nextAction }
    else if (report.role === 'close-dev') {
      if (report.verdict === 'PASS') { w.feature = { branch: receipt.feature.branch, sha: receipt.feature.sha, tree: receipt.feature.tree }; w.qa = null; w.stage = 'FEATURE_QA' }
    } else if (report.role === 'close-qa') {
      w.qa = { messageId: receipt.messageId, ...report }
      w.stage = report.verdict === 'FAIL' ? 'DEVELOPING' : w.stage === 'FEATURE_QA' ? 'FEATURE_QA_PASS' : 'CANDIDATE_QA_PASS'
    }
    addOutbox(state, receipt.messageId, { roundId: r.roundId, verdict: report.verdict, nextAction: report.nextAction })
  } else if (command === 'resume') {
    const w = work(state, input); need(w?.stage === 'BLOCKED' && input.evidence && input.nextAction, 'Concrete unblock evidence required')
    w.stage = w.resumeStage; w.unblocked = { evidence: input.evidence, nextAction: input.nextAction }; delete w.blocker
  } else if (command === 'intent') {
    identity(input.id)
    need(!state.intents[input.id], 'Intent exists; reconcile before retry')
    const r = round(state, input.roundId)
    if (['promote-test', 'promote-prod', 'promote-main'].includes(input.kind)) {
      const created = state.intents[input.creationIntentId]
      need(created?.kind === `${input.kind}-pr` && created.status === 'DONE', 'Confirmed promotion PR creation intent required')
      const binding = { pr: created.observation.pr, headSha: created.headSha, headTree: created.headTree, headRef: created.headRef, baseRef: created.baseRef, baseSha: created.baseSha, baseTree: created.baseTree, ...(input.kind === 'promote-main' ? { candidateId: created.candidateId, gateRevision: created.gateRevision } : {}) }
      for (const key of Object.keys(binding)) if (input[key] !== undefined) need(input[key] === binding[key], `Promotion PR identity differs: ${key}`)
      input = { ...input, ...binding }
      operationGate(state, input)
    }
    if (PROMOTION_PRS[input.kind]) operationGate(state, input)
    if (input.kind === 'issue-create') {
      need(!Object.values(state.intents).some(o => o.roundId === input.roundId && o.kind === 'issue-create'), 'One combined issue operation per Open round')
      const payload = issueCreationPayload(state, input.roundId)
      for (const key of Object.keys(payload)) if (input[key] !== undefined) need(digest(input[key]) === digest(payload[key]), `Caller issue payload differs from verified reports: ${key}`)
      input = { ...input, ...payload }
      operationGate(state, input)
    }
    if (['release', 'close-issue', 'role-question'].includes(input.kind)) operationGate(state, input)
    if (input.kind === 'release') {
      const dispatch = releaseDispatchIdentity(input.dispatch)
      need(input.id === dispatch.operationId && input.operationKey === dispatch.operationKey && input.marker === dispatch.marker, 'Persisted release intent/dispatch identity mismatch')
      need(input.phase === dispatch.phase && input.headSha === dispatch.ref && /^[a-f0-9]{40}$/.test(input.workflowSha || ''), 'Pinned release workflow/ref identity required')
      need(Number.isFinite(Date.parse(input.createdAt)) && Date.parse(input.createdAt) > 0, 'Release intent creation time required')
      const prior = Object.values(state.intents).filter(o => o.kind === 'release' && o.roundId === input.roundId && o.phase === input.phase)
      need(Number.isSafeInteger(input.attempt) && input.attempt === prior.length + 1, 'Release phase attempt must advance exactly once')
    }
    const key = operationKey(input)
    need(!Object.values(state.intents).some(o => o.key === key), 'Duplicate operation key')
    const prepared = { ...input, key, marker: `<!-- orca-loop:${key} -->`, ownerRunId: r.runId, status: 'PREPARED', ...(input.kind === 'role-question' ? { preparedAt: new Date().toISOString() } : {}) }
    if (input.kind === 'issue-create' || input.kind === 'feature-pr' || PROMOTION_PRS[input.kind]) assertGitHubBody(prepared)
    state.intents[input.id] = prepared
  } else if (command === 'start-operation') {
    const op = state.intents[input.id]
    need(op?.status === 'PREPARED' && (op.kind === 'release' || op.reconciledAbsent === true), 'Must query external side effect before execution')
    operationGate(state, op)
    if (['merge-feature', 'promote-test', 'promote-prod', 'promote-main'].includes(op.kind)) {
      if (op.kind !== 'promote-main') need(!state.pendingRelease, 'Release operation is pending; merge/test/prod writes are serialized')
      need(!state.serialOperation, 'Merge/version allocation serialized')
      state.serialOperation = op.id
    }
    if (op.kind === 'release') {
      const prior = state.pendingRelease && state.intents[state.pendingRelease.intentId]
      const nextPhase = prior?.phase === 'qa' && prior.status === 'DONE' && op.phase === 'canary' && op.qaRun === state.pendingRelease.runId
      const retryFailed = prior?.status === 'FAILED' && state.pendingRelease.status === 'FAILED' && prior.phase === op.phase && op.attempt === prior.attempt + 1
      const sameCandidate = state.pendingRelease?.candidateId && state.pendingRelease.candidateId === op.candidateId && state.candidate?.gate?.revision === op.gateRevision
      need(!state.pendingRelease || nextPhase || retryFailed || sameCandidate, 'Prior release operation must be resolved before a new dispatch')
      state.pendingRelease = { intentId: op.id, phase: op.phase, candidateId: op.candidateId || null, operationKey: op.operationKey, status: 'DISPATCHING' }
    }
    op.status = 'RUNNING'; op.startedAt = new Date().toISOString()
  } else if (command === 'reconcile') {
    const op = state.intents[input.id]; need(op, 'Unknown intent')
    if (input.refreshPrepared === true) {
      if (preparedIssueRefreshGate(state, op, input)) return previous
      const observation = input.observation
      need(observation?.status === 'ABSENT' && observation.complete === true && observation.evidence, 'Complete native ABSENT observation required for prepared issue refresh')
      need(observation.key === op.key && observation.marker === op.marker && observation.repo === REPO && observation.revision === state.revision, 'Prepared refresh observation identity/marker/revision mismatch')
      const refreshed = { ...op, ...issueCreationPayload(state, op.roundId) }
      refreshed.key = operationKey(refreshed); refreshed.marker = `<!-- orca-loop:${refreshed.key} -->`
      operationGate(state, refreshed)
      if (refreshed.key === op.key) return previous
      refreshed.preparedRefresh = { previousKey: op.key, previousMarker: op.marker, previousDigest: digest(op), observation }
      delete refreshed.reconciledAbsent; delete refreshed.observation
      state.intents[op.id] = refreshed
      return state
    }
    need(input.observation?.key === op.key, 'Reconciliation identity mismatch')
    need(op.status !== 'ABSENT', 'Absent role question is terminal; ask the next attempt instead')
    const observation = input.observation
    // Optional: older intents and other callers carry no send evidence.
    if (input.sendFailure !== undefined) {
      need(op.kind === 'role-question' && op.status === 'RUNNING' && observation.status === 'UNKNOWN', 'Send failure evidence only records an uncertain role question send')
      op.sendFailure = validateSendFailure(input.sendFailure)
    }
    if (op.status === 'DONE') {
      need(op.kind === 'role-question' && observation.status === 'PRESENT' && observation.chatId === op.observation.chatId && observation.botId === op.observation.botId && observation.closed === true && observation.evidence, 'Unknown/completed intent')
      const r = round(state, op.roundId), w = r.type === 'Open' ? r : work(state, op)
      need(!w.assignments[`${op.role}:${op.attempt}`], 'A running/settled worker cannot be skipped through chat closure')
      w.roleTasks[`${op.role}:${op.attempt}`].closed = true
      op.observation = observation
      return state
    }
    if (op.kind === 'release') {
      need(['PENDING', 'PRESENT', 'UNKNOWN'].includes(observation.status), 'Release reconciliation must fail closed')
      if (observation.status === 'PENDING') {
        need(observation.runId && observation.marker === op.dispatch.marker && observation.evidence, 'Pending native release run identity required')
        op.status = 'WAITING'; op.observation = observation
        state.pendingRelease = { intentId: op.id, phase: op.phase, candidateId: op.candidateId || null, operationKey: op.operationKey, runId: observation.runId, status: 'WAITING' }
      } else if (observation.status === 'PRESENT') {
        const result = observation.result
        need(result?.status === 'CONFIRMED' && result.authorized === false && result.marker === op.dispatch.marker && result.request && digest(result.request) === digest(op.dispatch), 'Confirmed native request does not match persisted dispatch tuple')
        need(String(result.runId) === String(observation.runId) && observation.evidence, 'Confirmed native run identity required')
        need(result.nativeStatus === 'completed' && typeof result.nativeConclusion === 'string', 'Only completed native workflow may settle a release operation')
        op.status = result.nativeConclusion === 'success' ? 'DONE' : 'FAILED'; op.observation = observation
        state.pendingRelease = { intentId: op.id, phase: op.phase, candidateId: op.candidateId || null, operationKey: op.operationKey, runId: result.runId, status: op.status }
        if (op.phase === 'qa' && op.status === 'DONE') {
          const w = work(state, op)
          w.releaseQa = { status: 'success', runId: String(result.runId), sha: op.headSha, workflowSha: op.workflowSha, operationKey: op.operationKey, evidence: observation.evidence }
        }
        addOutbox(state, op.id, { releaseStatus: op.status, runId: result.runId, phase: op.phase, evidence: observation.evidence })
      } else {
        op.status = 'UNKNOWN'; op.observation = observation; op.blocker = 'UNKNOWN native release dispatch; never redispatch'
        state.pendingRelease = { intentId: op.id, phase: op.phase, candidateId: op.candidateId || null, operationKey: op.operationKey, status: 'UNKNOWN' }
      }
    } else if (observation.status === 'ABSENT' && op.status === 'PREPARED') { op.reconciledAbsent = true; op.observation = observation }
    else if (observation.status === 'ABSENT' && op.kind === 'role-question' && ['RUNNING', 'UNKNOWN'].includes(op.status) && observation.complete === true && Date.now() - Date.parse(op.startedAt) >= ROLE_SEND_SETTLE_MS && (observation.since === null || Date.parse(observation.since) <= Date.parse(op.startedAt))) {
      // Proven never delivered: consume this attempt so the next one may be asked; it can never be revived.
      const r = round(state, op.roundId), w = r.type === 'Open' ? r : work(state, op)
      w.roleTasks ||= {}; w.roleAttempts ||= {}
      need(!w.roleTasks[`${op.role}:${op.attempt}`] && (w.roleAttempts[op.role] || 0) === op.attempt - 1, 'Role question slot already used; manual reconciliation required')
      w.roleTasks[`${op.role}:${op.attempt}`] = { taskId: op.id, dispatchId: op.id, botId: state.config.roles[op.role].id, chatId: null, marker: op.marker, attempt: op.attempt, closed: true, absent: true }
      w.roleAttempts[op.role] = op.attempt
      op.status = 'ABSENT'; op.observation = observation; delete op.blocker
      addOutbox(state, op.id, observation)
    }
    else if (observation.status === 'PRESENT') {
      need(observation.evidence, 'External evidence required')
      if (PROMOTION_PRS[op.kind]) {
        need(Number.isSafeInteger(observation.pr) && observation.pr > 0 && observation.marker === op.marker, 'Native promotion PR number/marker required')
        for (const key of ['headSha', 'headTree', 'baseSha', 'baseTree', 'headRef', 'baseRef']) need(observation[key] === op[key], `Promotion PR reconciliation identity mismatch: ${key}`)
      }
      if (['merge-feature', 'promote-test', 'promote-prod', 'promote-main'].includes(op.kind)) {
        sha(observation.sha); sha(observation.tree)
        need(observation.tree === op.headTree, 'Merged tree differs; fresh QA required')
        const w = work(state, op)
        const branch = { 'merge-feature': 'dev', 'promote-test': 'test', 'promote-prod': 'prod', 'promote-main': 'main' }[op.kind]
        w[branch] = { sha: observation.sha, tree: observation.tree }
        w.stage = { 'merge-feature': 'DEV_MERGED', 'promote-test': 'CANDIDATE_QA', 'promote-prod': 'PROD_READY', 'promote-main': 'MAIN_SYNCED' }[op.kind]
      }
      if (op.kind === 'issue-create') round(state, op.roundId).issueCreated = observation.issue
      if (op.kind === 'role-question') {
        const r = round(state, op.roundId)
        const bot = state.config.roles[op.role]
        need(observation.botId === bot.id && observation.chatId, 'Role question chat/bot mismatch')
        const w = r.type === 'Open' ? r : work(state, op)
        w.roleTasks ||= {}; w.roleAttempts ||= {}
        const interrupted = w.assignments[`${op.role}:${op.attempt - 1}`]
        if (interrupted?.status === 'INTERRUPTED') need(observation.chatId !== interrupted.chatId, 'Interrupted assignment requires a fresh role chat')
        need(typeof observation.messageId === 'string' && observation.messageId, 'Native role question message id required')
        w.roleTasks[`${op.role}:${op.attempt}`] = { taskId: op.id, dispatchId: op.id, botId: bot.id, chatId: observation.chatId, messageId: observation.messageId, marker: op.marker, attempt: op.attempt, closed: observation.closed === true }
        w.roleAttempts[op.role] = op.attempt
      }
      if (op.kind === 'close-issue') { need(state.candidate.status === 'DELIVERED', 'Stable delivery required'); issue(state, op.issue).stage = 'DELIVERED' }
      op.status = 'DONE'; op.observation = observation
      if (state.serialOperation === op.id) state.serialOperation = null
      addOutbox(state, op.id, observation)
    } else { op.status = 'UNKNOWN'; op.observation = observation; op.blocker = 'Reconcile external side effects; never blindly retry' }
  } else if (command === 'candidate') {
    need(input.validated?.id && input.envelope?.protocol === 'orca-release/v1' && input.envelope.candidate?.kind === 'candidate', 'Canonical validated candidate required')
    const id = input.envelope.candidate.payload.id
    need(input.validated.id === id, 'Canonical projection identity mismatch')
    if (state.candidates[id] && state.candidate?.id === id) {
      const archived = state.candidates[id]
      need(digest(archived.candidate) === digest(input.envelope.candidate), 'Candidate id cannot be reused')
      need(Array.isArray(input.envelope.events) && input.envelope.events.length === archived.events.length, 'Duplicate candidate registration changed its evidence history')
      for (let index = 0; index < archived.eventDigests.length; index++) need(digest(input.envelope.events[index]) === archived.eventDigests[index], `Duplicate candidate registration forked history at sequence ${index + 1}`)
      return previous
    }
    const issuer = input.envelope.candidate.issuer
    need(state.pendingRelease?.phase === 'canary' && state.pendingRelease.status === 'DONE' && String(issuer?.runId) === String(state.pendingRelease.runId) && issuer?.operationKey === state.pendingRelease.operationKey, 'Candidate must match the exact confirmed canary dispatch')
    need(!state.candidates[id], 'Candidate id cannot be reused')
    if (state.candidate) {
      const old = state.candidates[state.candidate.id]
      const confirmedNextCanary = state.pendingRelease?.phase === 'canary' && state.pendingRelease.status === 'DONE' && String(issuer?.runId) === String(state.pendingRelease.runId) && issuer?.operationKey === state.pendingRelease.operationKey
      const settled = ['DELIVERED', 'FAILED'].includes(state.candidate.status) && (state.pendingRelease === null || confirmedNextCanary)
      const failureSafe = state.candidate.status !== 'FAILED' || (old?.gate?.health && ['unhealthy', 'gap'].includes(old.gate.health) && !old.gate.stableIntent && !old.gate.stable && !old.gate.rollbackIntent && !old.gate.rolledBack)
      need(settled && failureSafe, 'One pending candidate at a time; unresolved stable/rollback effects block replacement')
      need(input.envelope.candidate.payload.canaryVersion !== old.candidate.payload.canaryVersion, 'Failed candidate requires a new canary version and clock')
    }
    const w = work(state, input)
    const target = input.baseline ? state.baseline?.prod : w?.prod
    need((input.baseline ? state.baseline?.stage === 'CANDIDATE_QA_PASS' : w?.stage === 'PROD_READY') && target?.sha === input.validated.prodSha && target.tree === input.validated.testedTree, 'Candidate must match independently QA-tested prod')
    const events = input.envelope.events
    need(Array.isArray(events), 'Canonical event history required')
    state.candidates[id] = { id, candidate: input.envelope.candidate, events: structuredClone(events), eventDigests: events.map(digest), status: 'PENDING', gate: null, operation: { intentId: state.pendingRelease.intentId, operationKey: state.pendingRelease.operationKey, runId: state.pendingRelease.runId } }
    state.candidate = { id, prodSha: target.sha, testedTree: target.tree, envelope: input.envelope, baseline: input.baseline === true, issue: input.issue || null, roundId: input.roundId, status: 'PENDING', gate: null }
    state.pendingRelease = { ...state.pendingRelease, candidateId: id, status: 'PENDING_GATE' }
  } else if (command === 'candidate-gate') {
    need(state.candidate && input.candidateId === state.candidate.id && input.validated, 'Candidate gate mismatch')
    need(['canary', 'probe', 'stable', 'close'].includes(input.phase), 'Unknown release phase')
    const record = state.candidates[state.candidate.id]
    need(record && digest(record.candidate) === digest(input.envelope?.candidate), 'Candidate identity changed or unknown')
    need(Array.isArray(input.envelope.events) && input.envelope.events.length >= record.events.length, 'Canonical evidence history was truncated')
    for (let index = 0; index < record.events.length; index++) {
      need(digest(input.envelope.events[index]) === record.eventDigests[index], `Canonical evidence history fork/truncation at sequence ${index + 1}`)
    }
    const ranks = { canary: 0, probe: 1, stable: 2, close: 3 }
    need(!state.candidate.gate || ranks[input.phase] >= ranks[state.candidate.gate.phase], 'Stale candidate gate cannot move backward')
    const oldPayload = state.candidate.envelope.candidate.payload, newPayload = input.envelope.candidate.payload
    for (const key of ['id', 'repo', 'formalVersion', 'canaryVersion', 'prodSha', 'testedTree', 'qaEvidence', 'packageIntegrity', 'businessDigest', 'lastStable']) need(digest(oldPayload[key]) === digest(newPayload[key]), `Candidate identity changed: ${key}`)
    if (input.envelope.events.length === record.events.length && state.candidate.gate?.phase === input.phase && digest(state.candidate.gate.evidence) === digest(input.validated)) return previous
    state.candidate.envelope = input.envelope
    state.candidate.gate = { phase: input.phase, revision: state.revision + 1, evidence: input.validated }
    record.events = structuredClone(input.envelope.events)
    record.eventDigests = input.envelope.events.map(digest)
    record.gate = structuredClone(input.validated)
    if (input.phase === 'close') { state.candidate.status = 'DELIVERED'; record.status = 'DELIVERED'; state.pendingRelease = null }
    else if (['unhealthy', 'gap'].includes(input.validated.health) && !input.validated.stableIntent && !input.validated.stable && !input.validated.rollbackIntent && !input.validated.rolledBack) { state.candidate.status = 'FAILED'; record.status = 'FAILED'; state.pendingRelease = null }
    else if (['unhealthy', 'gap'].includes(input.validated.health)) { state.candidate.status = 'BLOCKED'; record.status = 'BLOCKED' }
    else if (input.phase === 'stable' && input.validated.stable) state.candidate.status = 'STABLE'
  } else if (command === 'ack') {
    need(state.outbox[input.id], 'Unknown outbox'); state.outbox[input.id].status = 'SENT'; state.outbox[input.id].receipt = identity(input.receipt)
  } else throw new Error(`Unknown transition: ${command}`)
  return state
}
