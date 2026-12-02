#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DEFAULT_DIR, read, transaction, recover, operationGate, preparedIssueRefreshGate, assignmentRecoveryGate } from './state.mjs'
import { need, digest, releaseGate, REPO, PROMOTION_PRS } from './protocol.mjs'
import { loadLibrary, diagnostics, registration, writeGitHub, childEnvironment, validateProject } from './env.mjs'
import { nativeContext, assignmentObservation, interruptedAssignmentObservation, botTaskAssignment, botAnswerReceipt, prepareRoleQuestion, sendRoleQuestion, triggerObservation, promotionPRIntent, reportReceipt, ciObservation, reconcileObservation, sourceSnapshot, assertReleaseController, makeReleaseDispatch, dispatchRelease, recoverReleaseDispatch } from './native.mjs'

const help = `Orca Loop v3 (no scheduler). All mutations require --expect REV, except init/recover.
node scripts/loop/runtime.mjs COMMAND --dir DIR --input FILE --expect REV
COMMAND: init show recover recover-assignment snapshot trigger claim baseline assign report resume intent reconcile execute candidate candidate-gate ack env-check
init: project/repoId/source/roles/trustedKeys config; no credentials.
trigger: {type:Open|Close,automationId,leaderSessionId}; native fresh launch derives event/run/round and pinned snapshot.
intent: promote-test-pr|promote-prod-pr|promote-main-pr creates a pinned PR; promote-test|promote-prod|promote-main binds creationIntentId; issue-create derives compact body from verified reports.
reconcile: {id} reconciles; an untouched PREPARED issue-create may use {id,refreshPrepared:true,expectedKey} after complete all-state marker absence.
report: {report, messageId}; fetches native exact worker_done, never accepts a receipt file.
create bodies use gh --body-file - stdin and the final body plus marker must be <= 65536 characters.
assign: Close runId stays logical; nativeRunId and nativeBinding are verified from the exact native dispatch.
recover-assignment: {roundId,issue|baseline,role,attempt,dispatchId}; native revoked failed/stopped dispatch AND full positive exit evidence required; preserves owner/stage, no verdict.
candidate[-gate]: {envelope, issue|baseline, phase}; canonical signed release validator required.
execute: {id}; queries external effects, validates gate, journals RUNNING before command.
UNKNOWN/RUNNING effects are reconciled only, never blindly retried. No schedule is created.`
export async function main(argv) {
  const [command, ...args] = argv
  if (!command || command === '--help') return { help }
  const options = {}
  for (let i = 0; i < args.length; i += 2) { need(['--dir', '--input', '--expect'].includes(args[i]) && args[i + 1], 'Unknown/missing CLI option'); need(!options[args[i]], 'Duplicate CLI option'); options[args[i]] = args[i + 1] }
  const dir = path.resolve(options['--dir'] || DEFAULT_DIR)
  let input = options['--input'] ? JSON.parse(fs.readFileSync(options['--input'], 'utf8')) : {}
  let expected = options['--expect'] === undefined ? undefined : Number(options['--expect'])
  if (command === 'show') return read(dir)
  if (command === 'recover') return recover(dir)
  if (command === 'init') return transaction(dir, undefined, 'init', input)
  let state = read(dir)
  need(expected === state.revision && Number.isSafeInteger(expected), `CAS_CONFLICT: actual revision ${state.revision}`)
  // Send failure evidence comes only from execute's own send result, never from caller input.
  need(input?.sendFailure === undefined, 'Send failure evidence is recorded only by execute')
  // Cheap local state gates precede any native query or possible credential load.
  if (command === 'recover-assignment') {
    const assignment = assignmentRecoveryGate(state, input)
    if (assignment.status === 'INTERRUPTED') return transaction(dir, expected, command, { ...input, observation: assignment.interruption })
  }
  if (command === 'reconcile' && input.refreshPrepared === true && preparedIssueRefreshGate(state, state.intents[input.id], input)) return transaction(dir, expected, command, input)
  if (['execute', 'assign', 'intent'].includes(command) && input.id && state.intents[input.id]) operationGate(state, state.intents[input.id])
  const nativeCommands = ['snapshot', 'trigger', 'claim', 'baseline', 'assign', 'report', 'recover-assignment', 'reconcile', 'execute', 'candidate', 'candidate-gate', 'env-check']
  let ctx, reg, values
  if (nativeCommands.includes(command) || (command === 'intent' && (input.kind === 'release' || PROMOTION_PRS[input.kind]))) {
    reg = registration(state.config)
    values = loadLibrary()
    ctx = nativeContext(state.config, reg, values)
  }
  if (command === 'env-check') return { project: state.config.project, names: diagnostics(values) }
  if (command === 'snapshot') return sourceSnapshot(ctx)
  if (command === 'trigger') {
    need(input.leaderSessionId && input.automationId === state.config.automations[input.type], 'Native two-hour trigger identity required')
    input = triggerObservation(ctx, state, input)
  }
  if (command === 'claim') input = { ...input, nativeIssue: reconcileObservation(ctx, { kind: 'claim', issue: input.issue, roundId: input.roundId }, state) }
  if (command === 'baseline') {
    const branch = ctx.gh('branches/prod'), identity = branch.commit.sha
    const checks = ciObservation(ctx, identity)
    input = { ...input, sha: identity, tree: checks.tree }
  }
  if (command === 'assign') {
    botTaskAssignment(ctx, state, input)
    if (!input.role.startsWith('open-')) {
      const observed = assignmentObservation(ctx, input, state.config)
      input = { ...input, nativeRunId: observed.dispatch.runId, nativeBinding: observed.binding }
    }
  }
  if (command === 'report') input = { report: input.report, receipt: input.report.role.startsWith('open-') ? botAnswerReceipt(ctx, state, input.report) : reportReceipt(ctx, input.report, input.messageId, state) }
  if (command === 'recover-assignment') input = { ...input, observation: interruptedAssignmentObservation(ctx, state, input) }
  if (command === 'intent' && input.kind === 'promote-main-pr') {
    need(state.candidate, 'Canonical stable candidate required before main sync')
    const projection = await verifyCanonical(state.config, values, state.candidate.envelope, 'stable')
    need(projection.stable, 'Stable publication must be confirmed before main sync')
    state = transaction(dir, expected, 'candidate-gate', { candidateId: state.candidate.id, envelope: state.candidate.envelope, phase: 'stable', validated: projection })
    expected = state.revision
    input = { ...input, candidateId: state.candidate.id, gateRevision: state.candidate.gate.revision }
  }
  if (command === 'intent' && PROMOTION_PRS[input.kind]) input = promotionPRIntent(ctx, state, input)
  if (command === 'intent' && input.kind === 'release') {
    const requestedId = input.id
    const existing = Object.values(state.intents).find(op => op.kind === 'release' && op.requestedId === requestedId)
    if (existing) {
      for (const key of ['roundId', 'issue', 'baseline', 'phase', 'headSha', 'candidateId', 'candidate', 'qaRun', 'canaryNumber', 'attempt']) {
        if (input[key] !== undefined) need(input[key] === existing[key], `Existing release intent differs at ${key}`)
      }
      return existing
    }
    const workflowSha = assertReleaseController(ctx)
    if (!['qa', 'canary'].includes(input.phase)) {
      const phase = input.phase === 'verify-close' ? 'close' : input.phase === 'rollback' ? 'stable' : input.phase
      need(state.candidate, 'Canonical signed candidate state is required')
      const projection = await verifyCanonical(state.config, values, state.candidate.envelope, phase)
      need(projection.id === state.candidate.id && projection.prodSha === state.candidate.prodSha && projection.testedTree === state.candidate.testedTree, 'Canonical release projection differs from persistent candidate')
      state = transaction(dir, expected, 'candidate-gate', { candidateId: state.candidate.id, envelope: state.candidate.envelope, phase, validated: projection })
      expected = state.revision
      input.candidateId = state.candidate.id
      input.candidate = state.candidate.envelope.candidate.payload.canaryVersion
      input.baseline = state.candidate.baseline
      input.issue = state.candidate.issue || undefined
      input.roundId = state.candidate.roundId
      input.headSha = state.candidate.prodSha
      input.gateRevision = state.candidate.gate.revision
    }
    const branch = ctx.gh('branches/prod')
    need(branch.commit.sha === input.headSha, 'Release intent must use current exact prod head')
    const identity = ciObservation(ctx, input.headSha)
    input.headTree = identity.tree
    input.workflowSha = workflowSha
    input.createdAt = new Date().toISOString()
    input.attempt = input.attempt || Object.values(state.intents).filter(op => op.kind === 'release' && op.roundId === input.roundId && op.phase === input.phase).length + 1
    input.requestedId = requestedId
    const operationId = digest({ protocol: 'orca-loop/operation/v1', requestedId, roundId: input.roundId, issue: input.issue || null, baseline: input.baseline === true, phase: input.phase, headSha: input.headSha, candidateId: input.candidateId || null, candidate: input.candidate || '', qaRun: input.qaRun || '', canaryNumber: input.canaryNumber || '', attempt: input.attempt })
    input.id = operationId
    input.dispatch = makeReleaseDispatch(ctx, { operationId, phase: input.phase, ref: input.headSha, candidate: input.candidate || '', qaRun: String(input.qaRun || ''), canaryNumber: String(input.canaryNumber || '') })
    input.operationKey = input.dispatch.operationKey
    input.marker = input.dispatch.marker
  }
  if (command === 'reconcile') {
    const op = state.intents[input.id]
    if (op?.kind === 'release') {
      let result
      try { result = recoverReleaseDispatch(ctx, op) }
      catch { input = { id: op.id, observation: { key: op.key, status: 'UNKNOWN', evidence: 'canonical native dispatch recovery returned UNKNOWN; no redispatch' } } }
      if (result) input = { id: op.id, observation: result.status === 'PENDING'
        ? { key: op.key, status: 'PENDING', runId: result.runId, marker: result.marker, evidence: 'canonical release recover-dispatch' }
        : { key: op.key, status: 'PRESENT', runId: result.runId, marker: result.marker, evidence: 'canonical release recover-dispatch', result } }
    } else input = { ...input, observation: reconcileObservation(ctx, op, state) }
  }
  if (command === 'candidate' || command === 'candidate-gate') {
    const payload = input.envelope?.candidate?.payload
    need(payload?.repo === REPO, 'Wrong candidate repository')
    const checks = ciObservation(ctx, payload.prodSha)
    const branch = ctx.gh('branches/prod')
    need(branch.commit.sha === payload.prodSha, 'Current prod head differs from candidate')
    const phase = input.phase === 'verify-close' ? 'close' : input.phase || 'probe'
    input = { ...input, phase, candidateId: payload.id, validated: await verifyCanonical(state.config, values, input.envelope, phase) }
  }
  if (command === 'execute') {
    const op = state.intents[input.id]
    if (op?.kind === 'release') {
      operationGate(state, op)
      assertReleaseController(ctx, op.workflowSha)
      let current = state
      if (op.status === 'PREPARED') {
        current = transaction(dir, expected, 'start-operation', { id: op.id })
        try { dispatchRelease(ctx, current.intents[op.id]) } catch { /* outcome is reconciled below; never redispatch */ }
      } else need(['RUNNING', 'WAITING', 'UNKNOWN'].includes(op.status), 'Release operation already settled')
      const running = current.intents[op.id]
      let result
      try { result = recoverReleaseDispatch(ctx, running) } catch { return transaction(dir, current.revision, 'reconcile', { id: op.id, observation: { key: running.key, status: 'UNKNOWN', evidence: 'canonical native dispatch recovery returned UNKNOWN; no redispatch' } }) }
      const observation = result.status === 'PENDING'
        ? { key: running.key, status: 'PENDING', runId: result.runId, marker: result.marker, evidence: 'canonical release recover-dispatch' }
        : { key: running.key, status: 'PRESENT', runId: result.runId, marker: result.marker, evidence: 'canonical release recover-dispatch', result }
      return transaction(dir, current.revision, 'reconcile', { id: op.id, observation })
    }
    operationGate(state, op)
    const observation = reconcileObservation(ctx, op, state)
    const observed = transaction(dir, expected, 'reconcile', { id: op.id, observation })
    if (observation.status !== 'ABSENT') return observed
    if (op.status !== 'PREPARED') {
      if (observed.intents[op.id].status === 'ABSENT') return observed
      throw new Error('Operation result uncertain; no blind retry')
    }
    if (op.kind === 'role-question') return executeRoleQuestion(dir, ctx, observed, op)
    if (['merge-feature', 'promote-test', 'promote-prod', 'promote-main'].includes(op.kind) || PROMOTION_PRS[op.kind]) ciObservation(ctx, op.headSha)
    const running = transaction(dir, observed.revision, 'start-operation', { id: op.id })
    try {
      writeGitHub({ cwd: ctx.cwd, registration: reg, values, state: running, op: running.intents[op.id], operationGate })
    } catch {
      // Command transport/exit cannot prove whether the side effect happened.
      return transaction(dir, running.revision, 'reconcile', { id: op.id, observation: { key: op.key, status: 'UNKNOWN', evidence: 'command result uncertain; query native service' } })
    }
    return transaction(dir, running.revision, 'reconcile', { id: op.id, observation: reconcileObservation(ctx, op, running) })
  }
  need(!['start-operation'].includes(command), 'Internal transition is not a public command')
  return transaction(dir, expected, command, input)
}
// Local checks, the prompt (with its GitHub read) and the body file come before start-operation: their failure leaves
// the intent PREPARED, so the same intent can simply be executed again. Only the send itself runs under RUNNING.
export function executeRoleQuestion(dir, ctx, observed, op, env = process.env) {
  let question
  try { question = prepareRoleQuestion(ctx, observed, observed.intents[op.id], env) }
  catch (error) { throw new Error(`Role question not sent; intent stays PREPARED, fix the cause and execute it again: ${error.message}`) }
  let running, sent
  try {
    running = transaction(dir, observed.revision, 'start-operation', { id: op.id })
    sent = sendRoleQuestion(ctx, question)
  } finally { question.remove() }
  if (sent.failure) {
    // A refused or failed send still cannot prove that nothing was delivered, so the intent stays UNKNOWN.
    console.error(JSON.stringify({ warning: 'Role question send failed; intent recorded UNKNOWN, reconcile its role chats before any retry', sendFailure: sent.failure }))
    return transaction(dir, running.revision, 'reconcile', { id: op.id, observation: { key: op.key, status: 'UNKNOWN', evidence: 'Orca send result uncertain; reconcile role chat mailboxes' }, sendFailure: sent.failure })
  }
  // The fresh role chat can appear a moment after send returns; look briefly before recording UNKNOWN.
  let observation = reconcileObservation(ctx, running.intents[op.id], running)
  for (let i = 0; i < 10 && observation.status === 'ABSENT'; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000)
    observation = reconcileObservation(ctx, running.intents[op.id], running)
  }
  return transaction(dir, running.revision, 'reconcile', { id: op.id, observation })
}
export async function verifyCanonical(config, values, envelope, phase) {
  const root = validateProject(config.source, registration(config))
  const helper = path.join(root, 'scripts/release-candidate-cli.mjs')
  need(fs.existsSync(helper), 'Canonical release verify-state helper is not integrated; fail closed')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-verify-state-'))
  const file = path.join(temp, 'candidate.json')
  try {
    fs.writeFileSync(file, JSON.stringify(envelope), { mode: 0o600 })
    const result = spawnSync(process.execPath, ['scripts/release-candidate-cli.mjs', 'verify-state', '--state', file, '--phase', phase], { cwd: root, env: childEnvironment(values, ['GH_TOKEN', 'RELEASE_TRUSTED_KEYS']), shell: false, windowsHide: true, encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024 })
    need(!result.error && result.status === 0, 'Canonical release verify-state rejected or failed; output suppressed')
    return JSON.parse(result.stdout)
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2)) }
  catch (error) { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1 }
}
