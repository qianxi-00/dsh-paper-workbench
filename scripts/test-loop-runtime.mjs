#!/usr/bin/env node
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(root, 'scripts/loop/runtime.mjs')
const temp = mkdtempSync(path.join(os.tmpdir(), 'loop-runtime-'))
let serial = 0
const { ROLE_BOTS, AUTOMATIONS } = await import('./loop/protocol.mjs')
const config = { project: 'github:qianxi-00/dsh-paper-workbench', repoId: '0fb1cf81-9fa3-4b3a-b6f3-caf6af841f6f', roles: structuredClone(ROLE_BOTS), automations: { ...AUTOMATIONS }, source: 'C:/Users/15146/Job Coding/dsh-paper-workbench' }
function input(value) { const f = path.join(temp, `input-${serial++}.json`); writeFileSync(f, JSON.stringify(value)); return f }
function command(dir, name, value, expect, ok = true) {
  const args = [cli, name, '--dir', dir, ...(value ? ['--input', input(value)] : []), ...(expect === undefined ? [] : ['--expect', String(expect)])]
  const r = spawnSync(process.execPath, args, { encoding: 'utf8' })
  if (ok) assert.equal(r.status, 0, `${name}: ${r.stdout}${r.stderr}`)
  else assert.notEqual(r.status, 0, `${name} should reject`)
  return { ...r, json: r.status === 0 ? JSON.parse(r.stdout) : null }
}
function setup() { const dir = path.join(temp, `state-${serial++}`); command(dir, 'init', config); return dir }
function show(dir) { return command(dir, 'show').json }
const { initial, operationGate, read, transaction, transition } = await import('./loop/state.mjs')
const { digest, releaseDispatchIdentity, REQUIRED_CHECKS, validateReport } = await import('./loop/protocol.mjs')
const { botAnswerReceipt, buildRolePrompt, ciObservation, reconcileObservation } = await import('./loop/native.mjs')
assert.throws(() => initial({ ...config, roles: { ...config.roles, 'close-release': { ...config.roles['close-release'], id: 'unexpected-bot-id' } } }), /registered six role bot/i)
assert.throws(() => initial({ ...config, automations: { ...config.automations, Close: 'old-close-automation' } }), /automation IDs/i)
function mutate(dir, name, value) { return transaction(dir, show(dir).revision, name, value) }
const sha = 'a'.repeat(40), tree = 'b'.repeat(40)
const dispatch = releaseDispatchIdentity({ operationId: '1'.repeat(64), phase: 'qa', ref: sha })
const expectedOperationKey = createHash('sha256').update(JSON.stringify({ canaryNumber: '', candidate: '', operationId: '1'.repeat(64), phase: 'qa', protocol: 'orca-release/v1', qaRun: '', ref: sha })).digest('hex')
assert.equal(dispatch.operationKey, expectedOperationKey, 'release operation key must match the canonical release worker tuple')
assert.equal(dispatch.marker, `orca-release/v1:${expectedOperationKey}`)
assert.throws(() => releaseDispatchIdentity({ ...dispatch, ref: tree }), /marker|key mismatch/i)
assert.throws(() => releaseDispatchIdentity({ ...dispatch, phase: 'unknown' }), /phase/i)
console.log('PASS shared release/v1 dispatch identity and tuple tamper rejection')
const openPromptState = initial(config)
openPromptState.rounds['open-prompt'] = { roundId: 'open-prompt', type: 'Open', runId: 'open-run', snapshot: { sha, tree, inventory: { issues: [], prs: [] } } }
const prompt = buildRolePrompt(null, openPromptState, { id: 'question-open-a-2', role: 'open-a', attempt: 2, roundId: 'open-prompt', marker: '<!-- marker -->', taskId: 'question-task-2', dispatchId: 'question-dispatch-2' })
assert.match(prompt, /run=open-run; round=open-prompt; task=question-task-2; dispatch=question-dispatch-2; attempt=2/)
assert.match(prompt, /workerId=f933d449-c7ac-4dea-9a15-13f5fa76f682/)
console.log('PASS role prompt carries persisted task/dispatch and exact retry attempt')
const openReport = { protocolVersion: 1, runId: 'open-run', roundId: 'open-prompt', taskId: 'open-task', dispatchId: 'open-dispatch', workerId: config.roles['open-a'].id, chatId: 'open-chat', role: 'open-a', attempt: 1, testedSha: sha, testedTree: tree, verdict: 'PASS', checks: [{ name: 'inventory', status: 'success', evidence: 'fixture:inventory' }], evidence: ['fixture:inventory'], notRun: [], nextAction: 'leader dedupe', findings: [{ fingerprint: 'finding-one', title: 'Fixture finding', evidence: ['fixture:evidence'], relatedIssueNumbers: [] }] }
const openState = initial(config)
openState.rounds['open-prompt'] = { roundId: 'open-prompt', type: 'Open', runId: 'open-run', leaderSessionId: 'open-leader', snapshot: { sha, tree, inventory: { issues: [], prs: [] } }, results: {}, assignments: { 'open-a:1': { ...openReport, status: 'RUNNING' } }, roleTasks: { 'open-a:1': { taskId: 'open-task', dispatchId: 'open-dispatch', botId: config.roles['open-a'].id, chatId: 'open-chat', messageId: 'msg-open-question', attempt: 1 } }, attempts: { 'open-a': 1 } }
const openCtx = { botList: () => [{ id: config.roles['open-a'].id, name: 'open-a', paused: false }], botChats: () => [{ id: 'open-chat', closed: false }], mailbox: id => id === 'open-leader' ? [{ id: 'msg-open-answer', type: 'status', from_handle: 'orca_session_id:open-chat', to_handle: 'orca_session_id:open-leader', thread_id: 'msg-open-question', body: JSON.stringify(openReport), payload: JSON.stringify({ requestId: 'msg-open-question', botAnswer: { from: 'open-a' } }) }] : [] }
const openReceipt = botAnswerReceipt(openCtx, openState, openReport)
validateReport(openReport, openState.rounds['open-prompt'].assignments['open-a:1'], openReceipt)
assert.match(openReceipt.messageId, /^bot-answer:/)
const openSettled = transition(openState, 'report', { report: openReport, receipt: openReceipt })
assert.ok(openSettled.reports[openReceipt.messageId])
assert.deepEqual(transition(openSettled, 'report', { report: openReport, receipt: openReceipt }), openSettled)
assert.throws(() => botAnswerReceipt(openCtx, openState, { ...openReport, nextAction: 'tampered' }), /differs from native/i)
console.log('PASS native bot answer deterministic receipt, replay idempotency and tamper rejection')
let ciState = 'failure'
const ciJobs = id => REQUIRED_CHECKS.map(name => ({ name, status: id === '200' && ciState === 'pending' ? 'in_progress' : 'completed', conclusion: id === '200' ? ciState === 'pending' ? null : ciState : 'success', head_sha: sha }))
const ciCtx = {
  gh(endpoint) {
    if (endpoint === `commits/${sha}`) return { sha, commit: { tree: { sha: tree } } }
    const id = endpoint.match(/^actions\/runs\/(\d+)$/)?.[1]
    const latest = id === '200'
    return { id, path: '.github/workflows/ci.yml', head_sha: sha, repository: { full_name: 'qianxi-00/dsh-paper-workbench' }, status: latest && ciState === 'pending' ? 'in_progress' : 'completed', conclusion: latest ? ciState === 'pending' ? null : ciState : 'success', created_at: latest ? '2026-11-30T12:00:00Z' : '2026-11-30T11:00:00Z', run_attempt: 1 }
  },
  pages(endpoint) {
    if (endpoint.includes('/check-runs?')) return [{ check_runs: [{ app: { slug: 'github-actions' }, head_sha: sha, details_url: 'https://github.com/qianxi-00/dsh-paper-workbench/actions/runs/200' }, { app: { slug: 'github-actions' }, head_sha: sha, details_url: 'https://github.com/qianxi-00/dsh-paper-workbench/actions/runs/100' }] }]
    const id = endpoint.match(/^actions\/runs\/(\d+)\/jobs/)?.[1]
    return [{ jobs: ciJobs(id) }]
  },
}
assert.throws(() => ciObservation(ciCtx, sha), /CI not successful/i)
ciState = 'pending'
assert.throws(() => ciObservation(ciCtx, sha), /CI not successful/i)
ciState = 'success'
assert.equal(ciObservation(ciCtx, sha).runId, '200')
console.log('PASS newest native CI run is authoritative; failed/pending runs cannot fall back to old success')
const closePromptState = initial(config)
closePromptState.rounds['close-prompt'] = { roundId: 'close-prompt', type: 'Close', runId: 'close-run' }
closePromptState.issues['7'] = { issue: 7, roundId: 'close-prompt', stage: 'CANDIDATE_QA', feature: { sha: 'c'.repeat(40), tree: 'd'.repeat(40) }, test: { sha, tree } }
const closePrompt = buildRolePrompt(null, closePromptState, { id: 'qa-question-task-2', role: 'close-qa', attempt: 2, roundId: 'close-prompt', issue: 7, marker: '<!-- qa marker -->' })
assert.match(closePrompt, /questionTaskId=qa-question-task-2/)
assert.match(closePrompt, /questionTaskId=qa-question-task-2; botId=a322e28f-d6c6-4f60-b2ed-ca4d9dc70b2a; chatId=this fresh role bot question chat/)
assert.match(closePrompt, /run=close-run; round=close-prompt; attempt=2/)
assert.match(closePrompt, /testedSha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; testedTree=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/)
assert.match(closePrompt, /worker-start.*actual Orca dispatch/s)
assert.match(closePrompt, /Keep this question's chatId, botId and attempt/)
assert.doesNotMatch(closePrompt, /workerId=a322e28f-d6c6-4f60-b2ed-ca4d9dc70b2a/)
// The child's worker_done wakes the role chat, not the leader, so the role bot itself must assign and report, then wake the leader by reply.
assert.match(closePrompt, /Immediately submit runtime assign.*still-active child.*worker_done.*Submit runtime report.*answer this question once/s)
assert.match(closePrompt, /C:\/Users\/15146\/Job Coding\/dsh-paper-workbench\/agent-docs\/loop\/operations\.md, leader\.md and close-qa\.md/)
assert.match(closePrompt, /--bot close-qa --all --json/)
assert.doesNotMatch(closePrompt, /taskId=qa-question-task-2; dispatch=qa-question-task-2/)
console.log('PASS Close QA retry prompt separates question identity from actual worker dispatch')
const trigger = (id, type = 'Close') => { const automationId = AUTOMATIONS[type], marker = `orca-loop/launch/v1:${automationId}:${type}`; return { eventId: id, automationId, runId: `run-${id}`, roundId: `round-${id}`, type, leaderSessionId: id, leaderObservation: { chatId: id, botId: ROLE_BOTS.leader.id, type, automationId, messageDigest: digest({ fixture: id }), marker, historyProof: { limited: false, entryCount: 1, shortenedTools: 0 }, automationLaunch: { executionId: `execution-${id}`, automationId, chatId: id, botId: ROLE_BOTS.leader.id, marker, trigger: 'manual', status: 'completed', outputComplete: true, outputPending: false, createdAt: 1, startedAt: 2, dispatchedAt: 3, launchedAt: 4, promptDigest: digest({ prompt: marker }) } }, snapshot: { sha, tree, inventory: { issues: [], prs: [] } } } }
function nativeClaim(state, issue, roundId = 'round-one') {
  const ctx = { pages: () => [[]], graphql: () => ({ data: { repository: { nameWithOwner: 'qianxi-00/dsh-paper-workbench', issue: { number: issue, state: 'OPEN', url: `https://github.com/qianxi-00/dsh-paper-workbench/issues/${issue}`, labels: { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false } }, closedByPullRequestsReferences: { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false } } } } } }) }
  return reconcileObservation(ctx, { kind: 'claim', issue, roundId }, state)
}
const assignment = (role, overrides = {}) => ({ roundId: 'round-one', issue: 7, role, taskId: `task-${role}`, dispatchId: `ctx-${role}`, workerId: `worker-${role}`, botId: config.roles[role]?.id, chatId: `chat-${role}`, runId: 'run-one', attempt: 1, testedSha: sha, testedTree: tree, ...overrides })
function issueQuestion(state, role, attempt = 1, issue = 7) {
  const id = `question-${role}-${attempt}`
  const op = { id, kind: 'role-question', roundId: 'round-one', issue, role, attempt, actor: 'leader', fromSessionId: 'one' }
  state = transactionFor(state, 'intent', op)
  const stored = state.intents[id]
  return transactionFor(state, 'reconcile', { id, observation: { key: stored.key, status: 'PRESENT', evidence: 'synthetic native chat fixture', botId: config.roles[role].id, chatId: `chat-${role}-${attempt}`, messageId: `msg-${role}-${attempt}` } })
}
function transactionFor(state, name, value) { return transition(state, name, value) }
try {
  // Removing the claim/CAS boundary makes two independent processes own the same issue.
  const dir = setup()
  mutate(dir, 'trigger', trigger('one'))
  const before = show(dir)
  const replay = mutate(dir, 'trigger', trigger('one'))
  assert.equal(replay.revision, before.revision, 'duplicate event is a no-op')
  const claimFile = input({ roundId: 'round-one', issue: 7, nativeIssue: nativeClaim(before, 7) })
  const transitionUrl = new URL('./loop/state.mjs', import.meta.url).href
  const results = await Promise.all(Array.from({ length: 8 }, () => new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import {transaction} from ${JSON.stringify(transitionUrl)}; try { transaction(process.argv[1], Number(process.argv[2]), 'claim', JSON.parse(process.argv[3])); process.exit(0) } catch { process.exit(1) }`, dir, String(before.revision), JSON.stringify(JSON.parse(readFileSync(claimFile, 'utf8')))], { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''; child.stdout.on('data', b => { output += b }); child.stderr.on('data', b => { output += b })
    child.on('close', code => resolve({ code, output }))
  })))
  assert.equal(results.filter(r => r.code === 0).length, 1, JSON.stringify(results))
  assert.throws(() => transaction(dir, show(dir).revision, 'claim', { roundId: 'round-one', issue: 8, nativeIssue: nativeClaim(show(dir), 8) }), /at most one/i)
  mutate(dir, 'trigger', trigger('two'))
  assert.throws(() => transaction(dir, show(dir).revision, 'claim', { roundId: 'round-two', issue: 7, nativeIssue: nativeClaim(show(dir), 7, 'round-two') }), /owner/i)
  console.log('PASS process race, CAS, trigger dedup, one-new-issue and global issue owner')

  // A dead lock is not sufficient to blindly retry an uncertain write.
  writeFileSync(path.join(dir, 'lock.json'), JSON.stringify({ pid: process.pid, host: os.hostname(), nonce: 'alive', createdAt: '2000-01-01' }))
  command(dir, 'recover', null, undefined, false)
  rmSync(path.join(dir, 'lock.json'))
  writeFileSync(path.join(dir, 'lock.json'), JSON.stringify({ pid: 2147483646, host: os.hostname(), nonce: 'dead' }))
  command(dir, 'show', null)
  command(dir, 'recover')
  assert.equal(existsSync(path.join(dir, 'lock.json')), false)
  console.log('PASS live holder refused despite old timestamp, dead holder explicit recovery')

  // Keep role completion distinct from an independent QA verdict.
  const roleDir = setup()
  command(roleDir, 'execute', { id: 'absent' }, show(roleDir).revision, false)
  let state = show(roleDir)
  state = transactionFor(state, 'trigger', trigger('one'))
  state = transactionFor(state, 'claim', { roundId: 'round-one', issue: 7, nativeIssue: nativeClaim(state, 7) })
  state = issueQuestion(state, 'close-dev')
  const report = { protocolVersion: 1, ...assignment('close-dev'), verdict: 'PASS', checks: [{ name: 'unit', status: 'success', evidence: 'fixture:unit' }], evidence: ['fixture:unit'], notRun: [], nextAction: 'independent QA' }
  const devQuestion = state.issues['7'].roleTasks['close-dev:1']
  Object.assign(report, { taskId: 'native-dev-task', dispatchId: 'native-dev-dispatch', questionTaskId: devQuestion.taskId, botId: config.roles['close-dev'].id, chatId: devQuestion.chatId })
  report.nativeRunId = 'run-native-dev'
  report.nativeBinding = { ...report, worktreeId: `${config.repoId}::fixture-dev`, assigneePaneKey: 'fixture:dev' }
  report.feature = { branch: 'agent/fixture', sha: 'c'.repeat(40), tree: 'd'.repeat(40) }
  const receipt = { type: 'worker_done', runId: report.runId, nativeRunId: report.nativeRunId, taskId: report.taskId, dispatchId: report.dispatchId, from: report.workerId, outcome: 'succeeded', messageId: 'msg-dev' }
  receipt.feature = { ...report.feature, repo: 'qianxi-00/dsh-paper-workbench', worktreeId: report.nativeBinding.worktreeId, bindingDigest: digest(report.nativeBinding), reportDigest: digest(report) }
  state = transactionFor(state, 'assign', report)
  state = transition(state, 'report', { report, receipt })
  assert.equal(state.issues['7'].stage, 'FEATURE_QA')
  state = issueQuestion(state, 'close-qa')
  const qaQuestion = state.issues['7'].roleTasks['close-qa:1']
  const qaAssignment = { ...assignment('close-qa'), nativeRunId: 'run-native-qa', taskId: 'native-qa-task', dispatchId: 'native-qa-dispatch', questionTaskId: qaQuestion.taskId, botId: config.roles['close-qa'].id, chatId: qaQuestion.chatId, testedSha: report.feature.sha, testedTree: report.feature.tree }
  qaAssignment.nativeBinding = { ...qaAssignment, worktreeId: `${config.repoId}::fixture-qa`, assigneePaneKey: 'fixture:qa' }
  assert.throws(() => transactionFor(state, 'assign', { ...qaAssignment, workerId: 'worker-close-dev' }), /independent/i)
  const qa = { ...report, ...qaAssignment, verdict: 'FAIL' }
  state = transactionFor(state, 'assign', qa)
  const qr = { ...receipt, nativeRunId: qa.nativeRunId, taskId: qa.taskId, dispatchId: qa.dispatchId, from: qa.workerId, messageId: 'msg-qa' }
  assert.throws(() => transactionFor(state, 'report', { report: { ...qa, attempt: 2 }, receipt: qr }), /identity|attempt|assignment/i)
  assert.throws(() => transactionFor(state, 'report', { report: { ...qa, testedTree: 'c'.repeat(40) }, receipt: qr }), /identity|tree/i)
  assert.throws(() => transactionFor(state, 'report', { report: { ...qa, questionTaskId: 'wrong-question' }, receipt: qr }), /question task mismatch/i)
  state = transactionFor(state, 'report', { report: qa, receipt: qr })
  assert.equal(state.issues['7'].stage, 'DEVELOPING')
  assert.deepEqual(transactionFor(state, 'report', { report: qa, receipt: qr }), state)
  assert.throws(() => transactionFor(state, 'assign', assignment('close-dev')), /attempt/i)
  console.log('PASS matching worker_done, independent QA, FAIL returns to dev, late report rejection')

  assert.throws(() => transactionFor(state, 'intent', { id: 'early', kind: 'release', roundId: 'round-one' }), /candidate|gate/i)
  mutate(dir, 'intent', { id: 'write-one', kind: 'feature-pr', roundId: 'round-one', issue: 7, headSha: sha, headTree: tree, branch: 'agent/fixture' }, undefined)
  command(dir, 'execute', { id: 'write-one' }, show(dir).revision, false)
  assert.equal(show(dir).intents['write-one'].status, 'PREPARED')
  let intentState = transactionFor(state, 'intent', { id: 'probe-pr', kind: 'feature-pr', roundId: 'round-one', issue: 7, headSha: sha, headTree: tree })
  const op = intentState.intents['probe-pr']
  intentState = transactionFor(intentState, 'reconcile', { id: op.id, observation: { key: op.key, status: 'UNKNOWN', evidence: 'synthetic ambiguous transport' } })
  assert.throws(() => transactionFor(intentState, 'start-operation', { id: op.id }), /query|reconcil/i)
  assert.throws(() => transactionFor(intentState, 'intent', { ...op }), /exists/i)
  assert.throws(() => transactionFor(intentState, 'reconcile', { id: op.id, observation: { key: 'wrong', status: 'PRESENT' } }), /identity/i)
  console.log('PASS irreversible command cannot bypass state gate')

  const releaseState = initial(config)
  releaseState.rounds['release-round'] = { roundId: 'release-round', type: 'Close', runId: 'run-release' }
  releaseState.baseline = { baseline: true, roundId: 'release-round', stage: 'BASELINE_QA', prod: { sha, tree }, roleTasks: {}, assignments: {}, attempts: {} }
  const makeReleaseOp = (phase, operationId, extras = {}) => {
    const dispatch = releaseDispatchIdentity({ operationId, phase, ref: sha, candidate: extras.candidate || '', qaRun: extras.qaRun || '', canaryNumber: extras.canaryNumber || '' })
    return { id: operationId, requestedId: `request-${phase}`, kind: 'release', roundId: 'release-round', baseline: true, phase, headSha: sha, headTree: tree, workflowSha: 'c'.repeat(40), createdAt: new Date().toISOString(), attempt: 1, dispatch, operationKey: dispatch.operationKey, marker: dispatch.marker, ...extras }
  }
  const baselineQa = makeReleaseOp('qa', '2'.repeat(64))
  assert.throws(() => transition(releaseState, 'intent', baselineQa), /independent QA|promoted prod/i)
  releaseState.baseline.stage = 'CANDIDATE_QA_PASS'
  let releaseFlow = transition(releaseState, 'intent', baselineQa)
  const qaIntent = releaseFlow.intents[baselineQa.id]
  releaseFlow = transition(releaseFlow, 'start-operation', { id: baselineQa.id })
  const confirmedQa = { status: 'CONFIRMED', authorized: false, marker: qaIntent.dispatch.marker, request: qaIntent.dispatch, runId: '8821', nativeStatus: 'completed', nativeConclusion: 'success' }
  releaseFlow = transition(releaseFlow, 'reconcile', { id: qaIntent.id, observation: { key: qaIntent.key, status: 'PRESENT', runId: '8821', marker: qaIntent.marker, evidence: 'fixture:canonical-recovery', result: confirmedQa } })
  assert.equal(releaseFlow.baseline.releaseQa.runId, '8821')
  const verifyClose = makeReleaseOp('verify-close', '6'.repeat(64), { candidate: '0.1.0-canary.1', candidateId: 'candidate-close', gateRevision: 9 })
  const closeGated = structuredClone(releaseFlow)
  closeGated.candidate = { id: 'candidate-close', prodSha: sha, gate: { phase: 'close', revision: 9 } }
  assert.doesNotThrow(() => operationGate(closeGated, verifyClose), 'close verification must use the canonical close gate')
  const staleCloseGate = structuredClone(closeGated)
  staleCloseGate.candidate.gate = { phase: 'stable', revision: 9 }
  assert.throws(() => operationGate(staleCloseGate, verifyClose), /candidate gate/i)
  const canary = makeReleaseOp('canary', '3'.repeat(64), { qaRun: '8821', canaryNumber: '0' })
  releaseFlow = transition(releaseFlow, 'intent', canary)
  releaseFlow = transition(releaseFlow, 'start-operation', { id: canary.id })
  assert.equal(releaseFlow.pendingRelease.status, 'DISPATCHING')
  assert.equal(releaseFlow.serialOperation, null, 'release/canary never holds the merge lock')
  const unknownRelease = makeReleaseOp('qa', '4'.repeat(64))
  const unknownBase = transition(releaseState, 'intent', unknownRelease)
  const unknownIntent = unknownBase.intents[unknownRelease.id]
  const unknownRunning = transition(unknownBase, 'start-operation', { id: unknownRelease.id })
  const fenced = transition(unknownRunning, 'reconcile', { id: unknownRelease.id, observation: { key: unknownIntent.key, status: 'UNKNOWN', evidence: 'fixture:zero-or-ambiguous-native-run' } })
  assert.equal(fenced.pendingRelease.status, 'UNKNOWN')
  const promotion = { id: 'promotion', kind: 'promote-test', roundId: 'release-round', baseline: true, headSha: sha, headTree: tree }
  assert.throws(() => operationGate(fenced, promotion), /release operation.*reconcile/i)
  const retry = makeReleaseOp('qa', '5'.repeat(64), { attempt: 2 })
  const retryIntent = transition(fenced, 'intent', retry)
  assert.throws(() => transition(retryIntent, 'start-operation', { id: retry.id }), /resolved|reconcile/i)
  assert.throws(() => transition(unknownRunning, 'reconcile', {
    id: unknownRelease.id,
    observation: {
      key: unknownIntent.key,
      status: 'PRESENT',
      runId: '8822',
      marker: unknownIntent.dispatch.marker,
      evidence: 'fixture:wrong-tuple',
      result: { ...confirmedQa, request: { ...unknownIntent.dispatch, ref: tree } },
    },
  }), /tuple/i)
  console.log('PASS exact QA-to-canary workflow dispatch identity, UNKNOWN fence, and no long canary lock')
  const failedPromotion = initial(config)
  failedPromotion.rounds['failed-promotion'] = { roundId: 'failed-promotion', type: 'Close', runId: 'failed-run' }
  failedPromotion.issues['7'] = { issue: 7, roundId: 'failed-promotion', stage: 'CANDIDATE_QA_PASS', test: { sha, tree } }
  failedPromotion.candidate = { id: 'failed-candidate', status: 'FAILED', prodSha: sha, testedTree: tree }
  failedPromotion.candidates['failed-candidate'] = { id: 'failed-candidate', gate: { health: 'unhealthy', stableIntent: null, stable: null, rollbackIntent: null, rolledBack: null } }
  const promoteAfterFailure = { id: 'promote-after-failure', kind: 'promote-prod', roundId: 'failed-promotion', issue: 7, headSha: sha, headTree: tree, pr: 88, creationIntentId: 'created-promotion', baseSha: 'c'.repeat(40) }
  failedPromotion.intents['created-promotion'] = { kind: 'promote-prod-pr', status: 'DONE', roundId: 'failed-promotion', issue: 7, headSha: sha, headTree: tree, baseSha: promoteAfterFailure.baseSha, observation: { pr: 88 } }
  assert.doesNotThrow(() => operationGate(failedPromotion, promoteAfterFailure), 'safe failed candidate may resume promotion')
  const unresolvedFailure = structuredClone(failedPromotion)
  unresolvedFailure.candidates['failed-candidate'].gate.stableIntent = 'stable-intent'
  assert.throws(() => operationGate(unresolvedFailure, promoteAfterFailure), /Pending candidate/i)
  const arbitraryFailure = structuredClone(failedPromotion)
  arbitraryFailure.candidates['failed-candidate'].gate.health = 'healthy'
  assert.throws(() => operationGate(arbitraryFailure, promoteAfterFailure), /Pending candidate/i)
  console.log('PASS failed candidate promotion requires reconciled unhealthy/gap evidence')

  // The persisted candidate history is append-only even if the release service
  // later returns a signed state with a deleted tail or a forked event.
  const candidatePayload = (id, version) => ({ id, repo: 'qianxi-00/dsh-paper-workbench', formalVersion: '0.1.0', canaryVersion: version, prodSha: sha, testedTree: tree, qaEvidence: { runId: 'qa-run' }, packageIntegrity: { canary: 'synthetic-canary', stable: 'synthetic-stable' }, businessDigest: 'synthetic-business', lastStable: { version: '0.0.1', sha, integrity: 'synthetic-stable' }, canaryStartedAt: null, eligibleAt: null, health: 'unknown' })
  const candidateEnvelope = (candidate, events, runId = 'canary-run', operationKey = 'canary-key') => ({ schemaVersion: 1, protocol: 'orca-release/v1', candidate: { schemaVersion: 1, protocol: 'orca-release/v1', kind: 'candidate', keyId: 'synthetic-release', issuer: { repo: 'qianxi-00/dsh-paper-workbench', workflow: '.github/workflows/release.yml', runId, runAttempt: 1, sha, operationKey }, payload: candidate, signature: 'synthetic-signature' }, events })
  const e1 = { kind: 'probe', sequence: 1, signature: 'synthetic-e1' }, e2 = { kind: 'probe', sequence: 2, signature: 'synthetic-e2' }
  const baseEnvelope = candidateEnvelope(candidatePayload('candidate-one', '0.1.0-canary.1'), [e1])
  const historyDir = setup()
  const historyState = initial(config)
  historyState.rounds['round-history'] = { roundId: 'round-history', type: 'Close', runId: 'run-history' }
  historyState.issues['7'] = { issue: 7, roundId: 'round-history', stage: 'PROD_READY', prod: { sha, tree } }
  historyState.candidate = { id: 'candidate-one', prodSha: sha, testedTree: tree, envelope: baseEnvelope, status: 'PENDING', gate: { phase: 'canary', revision: 0, evidence: { id: 'candidate-one', health: 'unknown' } } }
  historyState.candidates['candidate-one'] = { id: 'candidate-one', candidate: baseEnvelope.candidate, events: [e1], eventDigests: [digest(e1)], status: 'PENDING', gate: null, operation: { intentId: 'canary-op', operationKey: 'canary-key', runId: 'canary-run' } }
  writeFileSync(path.join(historyDir, 'state.json'), JSON.stringify(historyState))
  const appendedEnvelope = candidateEnvelope(baseEnvelope.candidate.payload, [e1, e2])
  const appended = transaction(historyDir, 0, 'candidate-gate', { candidateId: 'candidate-one', envelope: appendedEnvelope, phase: 'probe', validated: { id: 'candidate-one', health: 'healthy' } })
  assert.equal(appended.candidates['candidate-one'].events.length, 2)
  assert.equal(appended.revision, 1)
  const repeat = transaction(historyDir, 1, 'candidate-gate', { candidateId: 'candidate-one', envelope: appendedEnvelope, phase: 'probe', validated: { id: 'candidate-one', health: 'healthy' } })
  assert.equal(repeat.revision, 1, 'identical gate/event history is idempotent')
  const restarted = read(historyDir)
  assert.throws(() => transition(restarted, 'candidate-gate', { candidateId: 'candidate-one', envelope: baseEnvelope, phase: 'canary', validated: { id: 'candidate-one' } }), /truncat|stale|backward/i)
  assert.throws(() => transition(restarted, 'candidate-gate', { candidateId: 'candidate-one', envelope: candidateEnvelope(baseEnvelope.candidate.payload, [e1, { ...e2, signature: 'forked' }]), phase: 'probe', validated: { id: 'candidate-one' } }), /fork|truncat/i)
  assert.throws(() => transition(restarted, 'candidate-gate', { candidateId: 'candidate-one', envelope: candidateEnvelope({ ...baseEnvelope.candidate.payload, id: 'candidate-two' }, [e1, e2]), phase: 'probe', validated: { id: 'candidate-two' } }), /identity|candidate/i)
  const e3 = { kind: 'probe', sequence: 3, signature: 'synthetic-e3' }
  const unhealthyEnvelope = candidateEnvelope(baseEnvelope.candidate.payload, [e1, e2, e3])
  const failedCandidate = transition(restarted, 'candidate-gate', { candidateId: 'candidate-one', envelope: unhealthyEnvelope, phase: 'probe', validated: { id: 'candidate-one', health: 'unhealthy', stableIntent: null, stable: null, rollbackIntent: null, rolledBack: null } })
  assert.equal(failedCandidate.candidate.status, 'FAILED')
  assert.equal(failedCandidate.pendingRelease, null)
  const newPayload = candidatePayload('candidate-two', '0.1.0-canary.2')
  const newEnvelope = candidateEnvelope(newPayload, [], 'new-canary-run', 'new-canary-key')
  const replacementState = structuredClone(failedCandidate)
  replacementState.pendingRelease = { intentId: 'new-canary-op', phase: 'canary', status: 'DONE', runId: 'new-canary-run', operationKey: 'new-canary-key' }
  assert.throws(() => transition(replacementState, 'candidate', { roundId: 'round-history', issue: 7, envelope: candidateEnvelope(candidatePayload('candidate-reused-version', '0.1.0-canary.1'), [], 'new-canary-run', 'new-canary-key'), validated: { id: 'candidate-reused-version', prodSha: sha, testedTree: tree } }), /new canary version/i)
  const replacement = transition(replacementState, 'candidate', { roundId: 'round-history', issue: 7, envelope: newEnvelope, validated: { id: 'candidate-two', prodSha: sha, testedTree: tree } })
  assert.equal(replacement.candidate.id, 'candidate-two')
  assert.ok(replacement.candidates['candidate-one'], 'failed immutable candidate remains archived')
  assert.throws(() => transition(replacement, 'candidate', { roundId: 'round-history', issue: 7, envelope: candidateEnvelope(candidatePayload('candidate-one', '0.1.0-canary.1'), [e1], 'new-canary-run', 'new-canary-key'), validated: { id: 'candidate-one', prodSha: sha, testedTree: tree } }), /cannot be reused|exact confirmed/i)
  const activeDuplicateBase = structuredClone(replacement)
  activeDuplicateBase.pendingRelease = { intentId: 'new-canary-op', phase: 'canary', status: 'DONE', runId: 'new-canary-run', operationKey: 'new-canary-key' }
  const duplicateCandidate = transition(activeDuplicateBase, 'candidate', { roundId: 'round-history', issue: 7, envelope: candidateEnvelope(newPayload, [], 'new-canary-run', 'new-canary-key'), validated: { id: 'candidate-two', prodSha: sha, testedTree: tree } })
  assert.equal(duplicateCandidate.revision, replacement.revision, 'identical active candidate registration is idempotent')
  assert.throws(() => transition(activeDuplicateBase, 'candidate', { roundId: 'round-history', issue: 7, envelope: candidateEnvelope(newPayload, [e1], 'new-canary-run', 'new-canary-key'), validated: { id: 'candidate-two', prodSha: sha, testedTree: tree } }), /evidence history/i)
  assert.throws(() => transition({ ...replacementState, pendingRelease: { ...replacementState.pendingRelease, status: 'UNKNOWN' } }, 'candidate', { roundId: 'round-history', issue: 7, envelope: newEnvelope, validated: { id: 'candidate-two', prodSha: sha, testedTree: tree } }), /exact confirmed canary/i)
  console.log('PASS candidate evidence prefix/digest persistence, fork/truncation/stale rejection and failed-version archive/replacement')
} finally {
  if (path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep)) rmSync(temp, { recursive: true, force: true })
}
