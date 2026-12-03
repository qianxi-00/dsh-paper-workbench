import { createHash } from 'node:crypto'

export const PROJECT = 'github:qianxi-00/dsh-paper-workbench'
export const REPO = 'qianxi-00/dsh-paper-workbench'
export const REPO_ID = '0fb1cf81-9fa3-4b3a-b6f3-caf6af841f6f'
export const RELEASE_PROTOCOL = 'orca-release/v1'
export const ROLES = ['leader', 'open-a', 'open-b', 'close-dev', 'close-qa', 'close-release']
export const ROLE_BOTS = {
  leader: { id: 'a48e792a-ea6e-4e95-b1df-94d41693a724', name: 'leader' },
  'open-a': { id: 'f933d449-c7ac-4dea-9a15-13f5fa76f682', name: 'open-a' },
  'open-b': { id: '27c9d588-01f7-4e4f-849a-60d176babe0f', name: 'open-b' },
  'close-dev': { id: 'cffc9f8c-1bf2-49b7-944a-3e95f91a6a47', name: 'close' },
  'close-qa': { id: 'a322e28f-d6c6-4f60-b2ed-ca4d9dc70b2a', name: 'close-qa' },
  'close-release': { id: '9e1d7b00-520f-4b43-81c3-10fcbdd271ba', name: 'close-release' },
}
export const AUTOMATIONS = { Open: 'fa4aaefb-1cdf-44d3-ac9a-1aecdf165e2f', Close: '829dcef9-488b-4e54-95d4-63b7e03112a7' }
// Fixed read-only query; no caller-supplied GraphQL document crosses the adapter.
export const CLAIM_ELIGIBILITY_QUERY = 'query LoopClaimEligibility($issue:Int!,$cursor:String){repository(owner:"qianxi-00",name:"dsh-paper-workbench"){nameWithOwner issue(number:$issue){number state url labels(first:100){totalCount nodes{name} pageInfo{hasNextPage endCursor}} closedByPullRequestsReferences(first:100,includeClosedPrs:false,after:$cursor){totalCount nodes{number state url headRefOid repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}}'
export const REQUIRED_CHECKS = ['ubuntu-latest', 'windows-latest', 'macos-latest'].flatMap(os => ['20', '22'].map(n => `${os} / Node ${n}`))
export function need(condition, message) { if (!condition) throw new Error(message) }
export const GITHUB_BODY_LIMIT = 65536
export function gitHubBody(op) { return `${op.body}\n\n${op.marker}` }
export function assertGitHubBody(op) {
  const length = gitHubBody(op).length
  need(length <= GITHUB_BODY_LIMIT, `GitHub 正文长度 ${length} 超过上限 ${GITHUB_BODY_LIMIT} 字符（含 marker）`)
  return length
}
export function identity(value, name = 'identity') { need(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9:._/-]{0,199}$/.test(value), `Invalid ${name}`); return value }
export function sha(value) { need(/^[a-f0-9]{40}$/.test(value || ''), 'Invalid SHA/tree'); return value }
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
  return JSON.stringify(value)
}
export function digest(value) { return createHash('sha256').update(canonical(value)).digest('hex') }
export function fixesIssue(body, issue) {
  const clauses = String(body || '').matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b[^\r\n]*/gi)
  return [...clauses].some(clause => [...clause[0].matchAll(/(?:([\w.-]+\/[\w.-]+)?#([1-9]\d*)|https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*))(?!\d)/gi)].some(m => (m[1] || m[3] || REPO).toLowerCase() === REPO.toLowerCase() && Number(m[2] || m[4]) === issue))
}
export const PROMOTION_PRS = { 'promote-test-pr': { headRef: 'dev', baseRef: 'test', stage: 'DEV_MERGED' }, 'promote-prod-pr': { headRef: 'test', baseRef: 'prod', stage: 'CANDIDATE_QA_PASS' }, 'promote-main-pr': { headRef: 'prod', baseRef: 'main', stage: 'PROD_READY' } }
export function releaseDispatchIdentity(input) {
  const allowed = new Set(['schemaVersion', 'protocol', 'operationId', 'phase', 'ref', 'candidate', 'qaRun', 'canaryNumber', 'operationKey', 'marker'])
  need(input && Object.keys(input).every(key => allowed.has(key)), 'Unknown release dispatch field')
  need(['operationId', 'phase', 'ref'].every(key => typeof input[key] === 'string') && ['candidate', 'qaRun', 'canaryNumber'].every(key => input[key] === undefined || typeof input[key] === 'string'), 'Release dispatch tuple fields must be strings')
  const tuple = {
    operationId: input?.operationId,
    phase: input?.phase,
    ref: input?.ref,
    candidate: input?.candidate || '',
    qaRun: input?.qaRun || '',
    canaryNumber: input?.canaryNumber || '',
  }
  need(/^[a-f0-9]{64}$/.test(tuple.operationId || '') && /^[a-f0-9]{40}$/.test(tuple.ref || ''), 'Invalid release dispatch operation/ref identity')
  need(['qa', 'canary', 'probe', 'stable', 'verify-close', 'rollback'].includes(tuple.phase), 'Invalid release dispatch phase')
  if (tuple.phase === 'qa') need(!tuple.candidate && !tuple.qaRun && !tuple.canaryNumber, 'QA dispatch inputs conflict')
  else if (tuple.phase === 'canary') need(!tuple.candidate && /^[1-9]\d*$/.test(tuple.qaRun) && /^(0|[1-9]\d*)$/.test(tuple.canaryNumber), 'Canary dispatch inputs conflict')
  else need(/^\d+\.\d+\.\d+-canary\.(0|[1-9]\d*)$/.test(tuple.candidate) && !tuple.qaRun && !tuple.canaryNumber, 'Candidate dispatch inputs conflict')
  const operationKey = digest({ protocol: RELEASE_PROTOCOL, ...tuple })
  const marker = `${RELEASE_PROTOCOL}:${operationKey}`
  need(input.schemaVersion === undefined || input.schemaVersion === 1, 'Unsupported release dispatch schema')
  need(input.protocol === undefined || input.protocol === RELEASE_PROTOCOL, 'Unsupported release dispatch protocol')
  need(input.operationKey === undefined || input.operationKey === operationKey, 'Release dispatch key mismatch')
  need(input.marker === undefined || input.marker === marker, 'Release dispatch marker mismatch')
  return { schemaVersion: 1, protocol: RELEASE_PROTOCOL, ...tuple, operationKey, marker }
}
export function resolveDeliveryFeature(report) {
  const legacyKeys = ['featureBranch', 'featureSha', 'featureTree']
  const hasLegacy = legacyKeys.some(key => Object.hasOwn(report, key))
  if (hasLegacy) need(legacyKeys.every(key => Object.hasOwn(report, key) && typeof report[key] === 'string'), 'Complete legacy delivered feature fields required')
  const legacy = { branch: report.featureBranch, sha: report.featureSha, tree: report.featureTree }
  const feature = Object.hasOwn(report, 'feature') ? report.feature : legacy
  need(feature && typeof feature === 'object' && !Array.isArray(feature) && typeof feature.branch === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(feature.branch) && !['dev', 'test', 'prod', 'main'].includes(feature.branch), 'Delivered feature branch required')
  need(typeof feature.sha === 'string' && typeof feature.tree === 'string', 'Invalid SHA/tree')
  sha(feature.sha); sha(feature.tree)
  if (hasLegacy) for (const key of ['branch', 'sha', 'tree']) need(feature[key] === legacy[key], 'Conflicting delivered feature fields: ' + key)
  return { branch: feature.branch, sha: feature.sha, tree: feature.tree }
}
export function validateReport(report, assignment, receipt) {
  need(report?.protocolVersion === 1, 'Unknown role protocol')
  for (const key of ['runId', 'roundId', 'taskId', 'dispatchId', 'workerId', 'chatId', 'botId', 'role', 'attempt', 'testedSha', 'testedTree']) {
    need(report[key] === assignment[key], `Report identity mismatch: ${key}`)
  }
  if (!report.role.startsWith('open-')) need(report.questionTaskId === assignment.questionTaskId, 'Close report question task mismatch')
  if (report.role.startsWith('open-')) {
    need(receipt?.type === 'bot-answer' && receipt.chatId === assignment.chatId && receipt.taskId === assignment.taskId && receipt.dispatchId === assignment.dispatchId && receipt.from === assignment.workerId, 'Exact role bot chat answer required')
  } else {
    validateNativeBinding(assignment)
    need(report.nativeRunId === assignment.nativeRunId, 'Report native Run mismatch')
    need(receipt?.type === 'worker_done' && receipt.outcome === 'succeeded', 'Native worker_done required; completion is not QA PASS')
    for (const key of ['runId', 'nativeRunId', 'taskId', 'dispatchId']) need(receipt[key] === assignment[key], `worker_done identity mismatch: ${key}`)
    need(receipt.from === assignment.workerId, 'worker_done sender mismatch')
  }
  identity(receipt.messageId)
  need(['PASS', 'FAIL', 'BLOCKED'].includes(report.verdict), 'Explicit verdict required')
  need(Array.isArray(report.checks) && Array.isArray(report.evidence) && Array.isArray(report.notRun), 'checks/evidence/notRun required')
  need(typeof report.nextAction === 'string' && report.nextAction.trim(), 'nextAction required')
  for (const check of report.checks) need(check.name && check.evidence && ['success', 'failure', 'skipped', 'cancelled', 'unknown'].includes(check.status), 'Invalid report check')
  if (report.verdict === 'PASS') {
    need(report.checks.length && report.checks.every(c => c.status === 'success') && report.evidence.length && !report.notRun.length, 'PASS requires successful checks, evidence and no not-run checks')
    if (report.role === 'close-dev') {
      const feature = resolveDeliveryFeature(report), observed = receipt.feature
      need(feature && typeof feature.branch === 'string' && feature.branch && feature.sha !== assignment.testedSha, 'Close Dev PASS requires a delivered feature distinct from the assignment input')
      sha(feature.sha); sha(feature.tree)
      need(observed?.repo === REPO && observed.worktreeId === assignment.nativeBinding.worktreeId && observed.bindingDigest === digest(assignment.nativeBinding) && observed.reportDigest === digest(report), 'Verified native feature observation required')
      for (const key of ['branch', 'sha', 'tree']) need(observed[key] === feature[key], `Delivered feature observation mismatch: ${key}`)
    }
  }
  if (report.role.startsWith('open-')) {
    need(Array.isArray(report.findings), 'Open report findings array required')
    for (const item of report.findings) need(typeof item.fingerprint === 'string' && item.fingerprint && typeof item.title === 'string' && Array.isArray(item.evidence) && item.evidence.length, 'Finding needs unique fingerprint, title and evidence')
  }
}
export function validateNativeBinding(assignment) {
  const binding = assignment.nativeBinding
  identity(assignment.nativeRunId, 'native orchestration Run')
  need(binding && ['runId', 'nativeRunId', 'roundId', 'taskId', 'dispatchId', 'workerId', 'questionTaskId', 'botId', 'chatId', 'role', 'attempt', 'testedSha', 'testedTree'].every(key => binding[key] === assignment[key]), 'Verified native assignment binding mismatch')
  need(typeof binding.worktreeId === 'string' && binding.worktreeId.startsWith(`${REPO_ID}::`) && [binding.assigneePaneKey, binding.processIncarnation].some(value => typeof value === 'string' && value.length > 0), 'Native worktree/pane identity missing')
}
export function validateInterruption(assignment, observed) {
  validateNativeBinding(assignment)
  need(observed?.binding && digest(observed.binding) === digest(assignment.nativeBinding), 'Interrupted native assignment binding mismatch')
  const { dispatch: d, worker: w, projection: p, terminalResource: resource } = observed
  need(d?.id === assignment.dispatchId && d.taskId === assignment.taskId && (d.task_id === undefined || d.task_id === assignment.taskId) && d.runId === assignment.nativeRunId && d.contractVersion === 1 && d.assigneeHandle === assignment.workerId, 'Interrupted native dispatch identity mismatch')
  need((d.assigneePaneKey ?? null) === (assignment.nativeBinding.assigneePaneKey ?? null) && (d.processIncarnation ?? null) === (assignment.nativeBinding.processIncarnation ?? null), 'Interrupted native pane/incarnation mismatch')
  need(!d.retryOfDispatchId && !observed.handedOnTo && d.hostScope?.kind === 'local' && d.hostScope.hostId === 'local', 'Interrupted dispatch replaced/retried or outside local host')
  need(['failed', 'stopped'].includes(d.status) && Number.isFinite(Date.parse(d.capabilityRevokedAt)) && typeof d.terminationReason === 'string' && d.terminationReason, 'Native dispatch must be terminal and explicitly revoked/stopped')
  need(w?.dispatchId === d.id && w.agentTerminalHandle === assignment.workerId && w.worktreeId === assignment.nativeBinding.worktreeId && ['failed', 'stopped'].includes(w.state), 'Interrupted worker identity/state mismatch')
  need(p?.id === d.id && p.dispatchId === d.id && p.taskId === d.taskId && p.runId === d.runId && p.host?.kind === 'local' && p.host.id === 'local' && p.workspace?.id === w.worktreeId && p.stage?.worker === w.state && p.stage.dispatch === d.status && p.stage.detail === w.stage && ['failed', 'stopped'].includes(p.outcome), 'Full native interrupted projection identity mismatch')
  need(p.liveness?.verdict === 'exited' && p.liveness.source === 'execution_host' && observed.observation?.status === 'exited' && observed.observation.exactWorker === true, 'Positive native process exit evidence required; unknown liveness cannot recover')
  need(p.resource?.ownerDispatchId === d.id && resource?.ownerDispatchId === d.id && resource.originDispatchId === d.id && resource.worktreeId === w.worktreeId && resource.terminalHandle === assignment.workerId && resource.endpointIncarnation === d.processIncarnation, 'Interrupted native resource handed on/replaced or identity unknown')
}
export function validateCI(observation, expectedSha, expectedTree, required = REQUIRED_CHECKS) {
  need(observation?.repo === REPO && observation.sha === expectedSha && observation.tree === expectedTree, 'CI identity mismatch')
  need(observation.status === 'completed' && observation.conclusion === 'success' && observation.workflowPath === '.github/workflows/ci.yml', 'CI not successful')
  for (const name of required) need(observation.jobs?.some(j => j.name === name && j.status === 'completed' && j.conclusion === 'success' && j.headSha === expectedSha), `Required CI not success: ${name}`)
}
// Summary of a failed role question send, kept on its UNKNOWN intent. Optional, so older intents stay valid;
// when present every field must have the format the runtime writes. IDs keep only the formats Orca emits.
export const ORCA_ERROR_CODE = /^[a-z][a-z0-9_]{0,79}$/
export const ORCA_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const SPAWN_ERROR_CODE = /^E[A-Z0-9_]{1,40}$/
export function validateSendFailure(value) {
  const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v)
  const text = (v, pattern) => typeof v === 'string' && pattern.test(v)
  need(plain(value) && Object.keys(value).every(k => ['stage', 'exitCode', 'signal', 'timedOut', 'durationMs', 'spawnError', 'orcaError', 'invalidFields'].includes(k)), 'Invalid role send failure evidence')
  need(['process', 'refused', 'exit', 'output', 'receipt'].includes(value.stage) && (value.exitCode === null || Number.isSafeInteger(value.exitCode)) && (value.signal === null || text(value.signal, /^SIG[A-Z0-9]{1,20}$/)) && typeof value.timedOut === 'boolean' && Number.isSafeInteger(value.durationMs) && value.durationMs >= 0, 'Invalid role send failure process result')
  need(value.spawnError === undefined || text(value.spawnError, SPAWN_ERROR_CODE), 'Invalid role send spawn error code')
  const e = value.orcaError
  if (e !== undefined) {
    need(plain(e) && Object.keys(e).every(k => ['code', 'message', 'orchestrationRequestId', 'effectsApplied'].includes(k)), 'Invalid Orca send error evidence')
    need((e.code === undefined || text(e.code, ORCA_ERROR_CODE)) && (e.message === undefined || (typeof e.message === 'string' && [...e.message].length <= 300)) && (e.orchestrationRequestId === undefined || text(e.orchestrationRequestId, ORCA_REQUEST_ID)) && (e.effectsApplied === undefined || typeof e.effectsApplied === 'boolean'), 'Invalid Orca send error evidence')
  }
  need(value.invalidFields === undefined || (Array.isArray(value.invalidFields) && value.invalidFields.length > 0 && new Set(value.invalidFields).size === value.invalidFields.length && value.invalidFields.every(f => ['spawnError', 'code', 'orchestrationRequestId', 'effectsApplied'].includes(f))), 'Invalid role send failure flags')
  return value
}

// Scope B owns the canonical release validator, including signatures and clock/health.
// Missing module/export is deliberately an error, never a fallback PASS.
export async function releaseGate(state, context) {
  const { validateReleaseEnvelope } = await import('../release-candidate.mjs')
  need(typeof validateReleaseEnvelope === 'function', 'Canonical release validator missing')
  return validateReleaseEnvelope(state, context)
}
