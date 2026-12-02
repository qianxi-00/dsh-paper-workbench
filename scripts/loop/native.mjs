import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { REPO, REPO_ID, CLAIM_ELIGIBILITY_QUERY, PROMOTION_PRS, ORCA_ERROR_CODE, ORCA_REQUEST_ID, SPAWN_ERROR_CODE, need, sha, digest, fixesIssue, validateCI, validateReport, validateNativeBinding, validateInterruption, releaseDispatchIdentity } from './protocol.mjs'
import { operationGate, assignmentRecoveryGate } from './state.mjs'
import { ORCA, runControlled, childEnvironment, validateProject, redact } from './env.mjs'

export function nativeContext(config, reg, values, cwd = config.source) {
  const run = (command, args) => JSON.parse(runControlled({ cwd, registration: reg, values, command, args }))
  const gh = endpoint => run('gh', ['api', `repos/${REPO}/${endpoint}`])
  const pages = endpoint => run('gh', ['api', `repos/${REPO}/${endpoint}`, '--paginate', '--slurp'])
  const graphql = (issue, cursor) => run('gh', ['api', 'graphql', '--method', 'POST', '-f', `query=${CLAIM_ELIGIBILITY_QUERY}`, '-F', `issue=${issue}`, ...(cursor ? ['-f', `cursor=${cursor}`] : [])])
  const orca = args => { const result = run(ORCA, ['orchestration', ...args, '--json', '--full']); need(result.ok, 'Native Orca command refused'); return result.result }
  const botList = () => { const result = run(ORCA, ['bot', 'list', '--json']); need(result.ok, 'Native bot list unavailable'); return result.result.bots }
  const botChats = name => { const result = run(ORCA, ['bot', 'chats', '--bot', name, '--all', '--json']); need(result.ok && Array.isArray(result.result.chats), 'Native bot chat inventory unavailable'); return result.result.chats }
  const chatHistory = id => { const result = run(ORCA, ['agent', 'read', `orca_session_id:${id}`, '--limit', '100', '--json']); need(result.ok, 'Native leader chat history unavailable'); return result.result }
  const automation = id => { const result = run(ORCA, ['automations', 'show', id, '--json']); need(result.ok && result.result?.automation, 'Native automation configuration unavailable'); return result.result.automation }
  const automationRuns = id => {
    const runs = [], cursors = new Set()
    let cursor
    do {
      const result = run(ORCA, ['automations', 'runs', '--id', id, '--limit', '100', ...(cursor === undefined ? [] : ['--cursor', String(cursor)]), '--json'])
      need(result.ok && Array.isArray(result.result?.runs) && Object.hasOwn(result.result, 'nextCursor'), 'Native automation run history incomplete')
      runs.push(...result.result.runs)
      cursor = result.result.nextCursor
      if (cursor === null) return runs
      need(Number.isSafeInteger(cursor) && cursor >= 0 && !cursors.has(cursor), 'Native automation run pagination unknown')
      cursors.add(cursor)
    } while (true)
  }
  // Mail addressed to one chat, in full. `bot chats` cuts lastAsked/lastSaid to 200 characters, so markers and reports are read from here.
  const mailbox = id => { const result = orca(['inbox', '--terminal', `orca_session_id:${id}`, '--limit', '100']); need(Array.isArray(result?.messages) && result.messages.length < 100, 'Native chat mailbox unavailable or incomplete'); return result.messages }
  return { cwd, reg, values, gh, pages, graphql, orca, botList, botChats, chatHistory, automation, automationRuns, mailbox }
}
function releaseCli(ctx, args, required = []) {
  const root = validateProject(ctx.cwd, ctx.reg)
  const cli = path.join(root, 'scripts/release-candidate-cli.mjs')
  need(fs.existsSync(cli), 'Canonical release CLI is not integrated; release operation blocked')
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, env: childEnvironment(ctx.values, required), shell: false, windowsHide: true, encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024 })
  need(!result.error && result.status === 0, 'Canonical release CLI rejected/failed; output suppressed')
  try { return JSON.parse(result.stdout) } catch { throw new Error('Canonical release CLI returned invalid JSON; output suppressed') }
}
export function assertReleaseController(ctx, pinnedSha) {
  const mainSha = pinnedSha ? sha(pinnedSha) : sha(ctx.gh('branches/main').commit.sha)
  const files = ['scripts/release-candidate.mjs', 'scripts/release-candidate-cli.mjs', '.github/workflows/release.yml']
  const text = {}
  for (const file of files) {
    const remote = ctx.gh(`contents/${file}?ref=${mainSha}`)
    need(remote.encoding === 'base64' && typeof remote.content === 'string', 'Pinned release controller content unavailable')
    const bytes = Buffer.from(remote.content.replace(/\s/g, ''), 'base64')
    const localPath = path.join(ctx.cwd, file)
    need(fs.existsSync(localPath) && fs.readFileSync(localPath).equals(bytes), `Local release controller differs from pinned main: ${file}`)
    text[file] = bytes.toString('utf8')
  }
  const workflow = text['.github/workflows/release.yml']
  need(workflow.includes('run-name: orca-release/v1:') && workflow.includes('inputs.operation_key') && workflow.includes('operation_id:') && workflow.includes('operation_key:') && workflow.includes('release-request'), 'Pinned workflow lacks release/v1 native dispatch marker')
  need(text['scripts/release-candidate.mjs'].includes('function dispatchIdentity') && text['scripts/release-candidate-cli.mjs'].includes('recover-dispatch') && text['scripts/release-candidate-cli.mjs'].includes('not-before'), 'Pinned canonical dispatch recovery API missing')
  return mainSha
}
export function makeReleaseDispatch(ctx, input) {
  const expected = releaseDispatchIdentity(input)
  const args = ['dispatch-marker', '--phase', expected.phase, '--ref', expected.ref, '--operation-id', expected.operationId, '--operation-key', expected.operationKey]
  if (expected.candidate) args.push('--candidate', expected.candidate)
  if (expected.qaRun) args.push('--qa-run', expected.qaRun)
  if (expected.canaryNumber) args.push('--canary-number', expected.canaryNumber)
  const request = releaseCli(ctx, args)
  need(digest(request) === digest(expected), 'Canonical release dispatch tuple disagrees with runtime; fail closed')
  return request
}
export function dispatchRelease(ctx, op) {
  assertReleaseController(ctx, op.workflowSha)
  const args = ['workflow', 'run', 'release.yml', '--repo', REPO, '--ref', 'main', '-f', `operation_id=${op.dispatch.operationId}`, '-f', `operation_key=${op.dispatch.operationKey}`, '-f', `phase=${op.dispatch.phase}`, '-f', `ref=${op.dispatch.ref}`]
  for (const [key, value] of [['candidate', op.dispatch.candidate], ['qa_run', op.dispatch.qaRun], ['canary_number', op.dispatch.canaryNumber]]) if (value) args.push('-f', `${key}=${value}`)
  const result = spawnSync('gh', args, { cwd: ctx.cwd, env: childEnvironment(ctx.values, ['GH_TOKEN']), shell: false, windowsHide: true, encoding: 'utf8', timeout: 120000, maxBuffer: 2 * 1024 * 1024 })
  need(!result.error && result.status === 0, 'Native release dispatch result uncertain; recover by the persisted marker, never blindly retry')
  return true
}
export function recoverReleaseDispatch(ctx, op) {
  assertReleaseController(ctx, op.workflowSha)
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-release-recovery-'))
  const request = path.join(temp, 'request.json')
  try {
    fs.writeFileSync(request, JSON.stringify(op.dispatch), { flag: 'wx', mode: 0o600 })
    const result = releaseCli(ctx, ['recover-dispatch', '--request', request, '--workflow-sha', op.workflowSha, '--not-before', op.createdAt], ['GH_TOKEN'])
    need(['CONFIRMED', 'PENDING'].includes(result.status) && result.authorized === false, 'Canonical release recovery did not prove a unique operation')
    return result
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}
function assertBot(ctx, config, role) {
  const expected = config.roles[role]
  need(expected && ctx.botList().some(b => b.id === expected.id && b.name === expected.name && b.paused !== true), `Configured ${role} bot missing or paused`)
  return expected
}
function automationLaunch(ctx, config, type, sessionId, first, marker) {
  need(typeof ctx.automation === 'function' && typeof ctx.automationRuns === 'function', 'Native automation launch binding unavailable for shortened tools')
  const id = config.automations[type], automation = ctx.automation(id)
  need(automation?.id === id && automation.bot?.botId === config.roles.leader.id && automation.bot.runsIn === 'new' && automation.reuseSession === false && automation.executionTargetType === 'local' && automation.executionTargetId === 'local', 'Native automation is not a fresh local leader launch')
  need(typeof automation.prompt === 'string' && automation.prompt === first.text && automation.prompt.includes(marker), 'Native automation complete initial prompt/marker mismatch')
  const all = [], ids = new Set()
  for (const automationId of Object.values(config.automations)) {
    const runs = ctx.automationRuns(automationId)
    need(Array.isArray(runs), 'Native automation run inventory incomplete')
    for (const run of runs) {
      need(typeof run?.id === 'string' && run.id && !ids.has(run.id) && run.automationId === automationId, 'Duplicate/mismatched native automation run inventory')
      ids.add(run.id); all.push(run)
    }
  }
  const matches = all.filter(run => run.chatSessionId === sessionId)
  need(matches.length === 1, 'Unique native automation/chat launch binding required')
  const run = matches[0]
  // Automation execution completion is distinct from chat turn completion; the
  // fresh chat's working/no-answer history remains the liveness authority.
  const outputPending = run.outputSnapshot === null && ['dispatched', 'running'].includes(run.status)
  const outputComplete = run.outputSnapshot?.truncated === false
  need(run.automationId === id && run.sessionKind === 'chat' && ['manual', 'scheduled'].includes(run.trigger) && ['dispatched', 'running', 'completed'].includes(run.status) && !run.error && (outputPending || outputComplete) && Number.isSafeInteger(run.createdAt) && run.createdAt > 0 && Number.isSafeInteger(run.startedAt) && run.startedAt >= run.createdAt && Number.isSafeInteger(run.dispatchedAt) && run.dispatchedAt >= run.startedAt && Number.isSafeInteger(run.launchedAt) && run.launchedAt >= run.dispatchedAt, 'Native automation launch unknown/stale/mismatched')
  return { executionId: run.id, automationId: id, chatId: sessionId, botId: automation.bot.botId, trigger: run.trigger, status: run.status, outputComplete, outputPending, createdAt: run.createdAt, startedAt: run.startedAt, dispatchedAt: run.dispatchedAt, launchedAt: run.launchedAt, promptDigest: digest(automation.prompt), marker }
}
export function verifyLeaderChat(ctx, config, sessionId, state, roundId, type) {
  const expected = assertBot(ctx, config, 'leader')
  const chat = ctx.botChats(expected.name).find(c => c.id === sessionId)
  need(chat && !chat.home && !chat.closed, 'Leader must run in a fresh, active bot chat')
  if (state) need(!Object.values(state.rounds).some(r => r.leaderSessionId === sessionId && r.roundId !== roundId), 'Leader fresh chat already used by another round')
  const bound = state?.rounds[roundId]
  if (bound) { need(bound.leaderSessionId === sessionId && bound.leaderObservation?.chatId === sessionId, 'Stored native leader launch binding missing'); return chat }
  need(['Open', 'Close'].includes(type) && typeof ctx.chatHistory === 'function', 'Native fresh leader launch history unavailable')
  const history = ctx.chatHistory(sessionId)
  need(history?.orcaSessionId === sessionId && history.kind === 'chat' && typeof history.limited === 'boolean' && Array.isArray(history.entries) && history.entries.length > 0 && history.entries.length < 100, 'Native fresh leader launch history incomplete')
  const messages = history.entries.filter(e => e.kind === 'message' && ['user', 'assistant'].includes(e.role))
  const marker = `orca-loop/launch/v1:${config.automations[type]}:${type}`
  need(history.entries[0] === messages[0] && history.entries.every(e => e.kind === 'tool' || (e.kind === 'message' && ['user', 'assistant'].includes(e.role) && !e.shortened && !e.truncated)) && history.state === 'working' && messages.filter(m => m.role === 'user').length === 1 && messages[0]?.role === 'user' && typeof messages[0].text === 'string' && messages[0].text.includes(marker) && !chat.lastSaid, 'Leader chat contains prior/truncated conversation or lacks the native initial launch marker')
  chat.launch = { chatId: sessionId, botId: expected.id, type, automationId: config.automations[type], messageDigest: digest(messages[0]), marker }
  const shortenedTools = history.entries.filter(e => e.kind === 'tool' && e.shortened === true).length
  need(history.limited ? shortenedTools > 0 : shortenedTools === 0, 'Native limited/shortened history flags disagree')
  chat.launch.automationLaunch = automationLaunch(ctx, config, type, sessionId, messages[0], marker)
  chat.launch.historyProof = { limited: history.limited, entryCount: history.entries.length, shortenedTools }
  return chat
}
export function leaderLaunch(ctx, state, input) {
  const chat = verifyLeaderChat(ctx, state.config, input.leaderSessionId, state, `round-${input.leaderSessionId}`, input.type)
  const existing = state.rounds[`round-${input.leaderSessionId}`]
  return { ...input, eventId: input.leaderSessionId, runId: `run-${input.leaderSessionId}`, roundId: `round-${input.leaderSessionId}`, leaderObservation: existing?.leaderObservation || chat.launch }
}
export function triggerObservation(ctx, state, input) {
  const launch = leaderLaunch(ctx, state, input)
  return { ...launch, snapshot: state.rounds[launch.roundId]?.snapshot || sourceSnapshot(ctx) }
}
export function buildRolePrompt(ctx, state, op, bot = state.config.roles[op.role]) {
  const role = op.role
  const r = state.rounds[op.roundId]
  const taskId = op.taskId || op.id, dispatchId = op.dispatchId || op.id
  const work = op.baseline ? state.baseline : state.issues[String(op.issue)]
  const tested = work?.stage === 'FEATURE_QA' ? work.feature : work?.stage === 'BASELINE_QA' ? work.prod : work?.test
  const target = r.type === 'Open' ? { type: 'snapshot', snapshot: r.snapshot } : { type: op.baseline ? 'baseline' : 'issue', issue: op.issue, stage: work?.stage, testedSha: tested?.sha, testedTree: tested?.tree }
  const identityInstructions = role.startsWith('open-')
    ? `Open bot-answer identity: taskId=${taskId}; dispatchId=${dispatchId}; workerId=${bot.id}; role=${role}; attempt=${op.attempt}.`
    : `Close question identity: questionTaskId=${taskId}; botId=${bot.id}; chatId=this fresh role bot question chat, resolved after native send; role=${role}; attempt=${op.attempt}. Dispatch a child worker in a new registered project worktree with native Orca worker-start (run it from this chat's own shell without --from; Orca identifies this chat by its session environment) and copy nativeRunId=dispatch.runId, taskId, dispatchId and workerId only from its actual Orca dispatch receipt. runId=${r.runId} remains the logical loop Run, not the native orchestration Run. Keep this question's chatId, botId and attempt and both Run IDs in the structured report; link questionTaskId=${taskId}. The child must send actual worker_done using one --payload object containing actual taskId, dispatchId, outcome:succeeded, protocolVersion:1, explicit verdict and reportDigest of the exact report, without mixing structured payload flags; see operations.md for shell:false argv. Completion alone never supplies PASS. Never fabricate worker_done, worker identity, task/dispatch IDs, or replace the child identity with the role bot.`
  return [
    `Loop v3 task role: ${role}; run=${r.runId}; round=${r.roundId}; ${role.startsWith('open-') ? `task=${taskId}; dispatch=${dispatchId}; ` : ''}attempt=${op.attempt}.`,
    `Operation marker ${op.marker}; include this exact marker in your JSON response.`,
    identityInstructions,
    `Report the exact tested SHA/tree; for this target use testedSha=${target.testedSha || r.snapshot?.sha || ''}; testedTree=${target.testedTree || r.snapshot?.tree || ''}.`,
    ...(role === 'close-dev' ? ['For Close Dev PASS retain testedSha/testedTree as the immutable assignment input and add feature:{branch,sha,tree} for the delivered commit. Commit and push that feature branch from the registered worker worktree; the delivery must descend from and differ from the input. Send the entire exact report JSON as the native worker_done body and hash the same object.'] : []),
    role.startsWith('open-')
      ? 'Answer with one native Orca reply to this question (orca orchestration reply --id <this question message id> --body-file <file>) whose entire body is exactly the JSON object below: no prose and no code fence.'
      : `Work order for this chat: (1) read ${state.config.source}/agent-docs/loop/operations.md, leader.md and ${role}.md, and run runtime commands from ${state.config.source} exactly as they describe (node scripts/loop/runtime.mjs COMMAND --input FILE --expect REV; on CAS_CONFLICT re-run show and retry the same input). (2) Start exactly one child with worker-start as leader.md shows. (3) Immediately submit runtime assign with the child's actual receipt and this chat's ID (the self=true chat in orca bot chats --bot ${bot.name} --all --json); assign only accepts a still-active child. (4) End the turn; Orca wakes this chat with the child's worker_done. (5) Submit runtime report with {report: the complete child report from that worker_done body, messageId: the actual worker_done message id}. (6) Then answer this question once with a native Orca reply (orca orchestration reply --id <this question message id> --body-file <file>) whose body is one JSON object {protocolVersion:1,status:"REPORTED"|"ASSIGN_FAILED"|"REPORT_FAILED"|"BLOCKED",role,attempt,questionTaskId,nativeRunId,taskId,dispatchId,workerId,verdict,messageId,error}. That reply only wakes the leader; a verdict counts only from the persisted runtime report. If a step fails, reply at once with the failing status and the exact error; never retry with new IDs.`,
    'Use only the following fixed snapshot and cite supplied issue/PR links as evidence. Do not create/modify/close GitHub issues or PRs. Return exactly one JSON object: {protocolVersion:1,runId,nativeRunId,roundId,taskId,dispatchId,workerId,chatId,botId,role,attempt,questionTaskId,testedSha,testedTree,verdict:"PASS"|"FAIL"|"BLOCKED",checks:[{name,status,evidence}],evidence:[...],notRun:[...],nextAction,findings:[{fingerprint,title,evidence:[...],relatedIssueNumbers:[]}]} . Open bot answers omit nativeRunId; they have no child dispatch.',
    JSON.stringify({ snapshot: r.snapshot, issue: r.issue ? ctx.gh(`issues/${r.issue}`) : null, target }),
  ].join('\n')
}
// Every step before the send is local or read-only, so execute runs them while the intent is still PREPARED and a
// failure leaves nothing to reconcile. The caller must call remove() on every path.
export function prepareRoleQuestion(ctx, state, op, env = process.env) {
  const identity = roleSendIdentity(op, env), childEnv = { ...childEnvironment(ctx.values), ...identity }
  const role = op.role, bot = assertBot(ctx, state.config, role)
  verifyLeaderChat(ctx, state.config, op.fromSessionId, state, op.roundId)
  const prompt = buildRolePrompt(ctx, state, op, bot)
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-question-'))
  const remove = () => fs.rmSync(temp, { recursive: true, force: true })
  try {
    const file = path.join(temp, 'question.txt')
    fs.writeFileSync(file, prompt, { mode: 0o600 })
    return { args: ['orchestration', 'send', '--to', `bot:${bot.name}`, '--chat', 'new', '--type', 'question', '--subject', `[${role}] ${op.roundId} ${op.marker}`, '--body-file', file, '--json'], env: childEnv, remove }
  } catch (error) { remove(); throw error }
}
// The send is the only step with an external effect. A failure returns a summary for the UNKNOWN record, never raw output or environment.
export function sendRoleQuestion(ctx, question) {
  const started = Date.now()
  let result
  try { result = spawnSync(ORCA, question.args, { cwd: ctx.cwd, env: question.env, shell: false, windowsHide: true, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 }) }
  catch (error) { result = { error } }
  let sent
  try { sent = JSON.parse(result.stdout) } catch { sent = null }
  if (!result.error && result.status === 0 && sent?.ok === true && /^msg_[\w-]+$/.test(sent.result?.messageId || '')) return { messageId: sent.result.messageId }
  return { failure: sendFailure(result, sent, Date.now() - started, { ...ctx.values, ORCA_BOT_TOOLS_TOKEN: question.env.ORCA_BOT_TOOLS_TOKEN }) }
}
// Runs of 24+ token characters that mix letters and digits, other than plain UUIDs, are treated as credentials.
const TOKEN_RUN = /[A-Za-z0-9_+/=-]{24,}/g
function scrub(text, secrets) {
  return redact(text, secrets).replace(TOKEN_RUN, run => ORCA_REQUEST_ID.test(run) || !/[A-Za-z]/.test(run) || !/[0-9]/.test(run) ? run : '[REDACTED]')
}
function sendFailure(result, sent, durationMs, secrets) {
  const refused = sent !== null && typeof sent === 'object' && sent.ok === false && sent.error !== null && typeof sent.error === 'object'
  const failure = {
    stage: result.error ? 'process' : refused ? 'refused' : result.status !== 0 ? 'exit' : sent?.ok !== true ? 'output' : 'receipt',
    exitCode: Number.isSafeInteger(result.status) ? result.status : null,
    signal: typeof result.signal === 'string' && /^SIG[A-Z0-9]{1,20}$/.test(result.signal) ? result.signal : null,
    timedOut: result.error?.code === 'ETIMEDOUT',
    durationMs: Math.max(0, durationMs),
  }
  // A present value with an unexpected format is dropped and named, never stored.
  const invalid = [], field = (name, value, valid) => { if (value === undefined) return undefined; if (valid(value)) return value; invalid.push(name) }
  const matches = pattern => v => typeof v === 'string' && pattern.test(v)
  if (result.error) { const code = field('spawnError', result.error.code, matches(SPAWN_ERROR_CODE)); if (code) failure.spawnError = code }
  if (refused) {
    const error = sent.error, data = error.data !== null && typeof error.data === 'object' ? error.data : {}
    const orcaError = {
      code: field('code', error.code, v => matches(ORCA_ERROR_CODE)(v) && redact(v, secrets) === v),
      message: typeof error.message === 'string' ? [...scrub(error.message, secrets)].slice(0, 300).join('') : undefined,
      orchestrationRequestId: field('orchestrationRequestId', data.orchestrationRequestId, matches(ORCA_REQUEST_ID)),
      effectsApplied: field('effectsApplied', data.effectsApplied, v => typeof v === 'boolean'),
    }
    failure.orcaError = Object.fromEntries(Object.entries(orcaError).filter(([, v]) => v !== undefined))
  }
  if (invalid.length) failure.invalidFields = invalid
  return failure
}
// Orca identifies a bot chat caller only by the chat's own session environment; `--from orca_session_id:` is
// refused for chats, and childEnvironment strips ORCA_*. Pass exactly the leader chat identity, never another one.
export function roleSendIdentity(op, env = process.env) {
  need(env.ORCA_AGENT_SESSION_ID && env.ORCA_AGENT_SESSION_ID === op.fromSessionId && typeof env.ORCA_BOT_TOOLS_TOKEN === 'string' && env.ORCA_BOT_TOOLS_TOKEN, 'Role questions must be sent from the round leader chat shell; Orca chat identity unavailable')
  return { ORCA_AGENT_SESSION_ID: env.ORCA_AGENT_SESSION_ID, ORCA_BOT_TOOLS_TOKEN: env.ORCA_BOT_TOOLS_TOKEN }
}
// A question sent with --chat new opens its chat, so only chats active since shortly before the send can hold it.
const ROLE_CHAT_WINDOW_MS = 10 * 60 * 1000
const handle = id => `orca_session_id:${id}`
function roleChat(ctx, state, op) {
  const bot = assertBot(ctx, state.config, op.role)
  const start = Date.parse(op.startedAt || op.preparedAt || '')
  const since = Number.isFinite(start) ? start - ROLE_CHAT_WINDOW_MS : null
  const chats = ctx.botChats(bot.name).filter(c => !c.home && !(since !== null && Number.isSafeInteger(c.lastActivityAt) && c.lastActivityAt < since))
  const matches = []
  for (const chat of chats) for (const m of ctx.mailbox(chat.id)) if (m.type === 'question' && m.to_handle === handle(chat.id) && String(m.subject).includes(op.marker)) matches.push({ chat, m })
  need(matches.every(({ m }) => m.from_handle === handle(op.fromSessionId)), 'Role question marker sent by another caller; manual reconciliation required')
  need(matches.length <= 1, 'Duplicate role question marker; manual reconciliation required')
  const evidence = `orca bot chats ${bot.name}; orchestration inbox --terminal for ${chats.length} chat(s)`
  if (!matches[0]) return { key: op.key, status: 'ABSENT', evidence, complete: true, since: since === null ? null : new Date(since).toISOString(), observedAt: new Date().toISOString() }
  const { chat, m } = matches[0]
  return { key: op.key, status: 'PRESENT', evidence, chatId: chat.id, botId: bot.id, closed: chat.closed === true, messageId: m.id }
}
function roleReport(body) {
  const text = String(body || '').trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/, '$1')
  try { const value = JSON.parse(text); return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined } catch { return undefined }
}
function answeredBy(message) {
  try { return JSON.parse(message.payload)?.botAnswer?.from } catch { return undefined }
}
export function botAnswerReceipt(ctx, state, report) {
  const r = state.rounds[report.roundId], bot = assertBot(ctx, state.config, report.role)
  const task = r.roleTasks[`${report.role}:${report.attempt}`]
  need(task && report.taskId === task.taskId && report.dispatchId === task.dispatchId && report.workerId === bot.id && report.chatId === task.chatId, 'Bot answer task/chat identity mismatch')
  need(!task.absent && task.messageId, 'Native role question message missing; reconcile the role question first')
  const answers = ctx.mailbox(r.leaderSessionId).filter(m => m.from_handle === handle(task.chatId) && m.to_handle === handle(r.leaderSessionId) && m.thread_id === task.messageId && answeredBy(m) === bot.name)
  const reports = answers.map(m => roleReport(m.body)).filter(Boolean)
  need(reports.length > 0, 'Role bot has not returned the required JSON report')
  need(new Set(reports.map(digest)).size === 1, 'Role bot returned conflicting JSON reports; manual reconciliation required')
  const observed = reports[0]
  need(digest(observed) === digest(report), 'Caller report differs from native role bot answer')
  return { type: 'bot-answer', messageId: `bot-answer:${digest({ taskId: task.taskId, dispatchId: task.dispatchId, from: bot.id, chatId: task.chatId, report: observed })}`, taskId: task.taskId, dispatchId: task.dispatchId, from: bot.id, chatId: task.chatId }
}
export function botTaskAssignment(ctx, state, assignment, allowClosed = false) {
  const r = state.rounds[assignment.roundId]
  const work = assignment.role.startsWith('open-') ? r : assignment.baseline ? state.baseline : state.issues[String(assignment.issue)]
  const bot = assertBot(ctx, state.config, assignment.role)
  const task = work?.roleTasks?.[`${assignment.role}:${assignment.attempt}`]
  need(task && task.taskId === (assignment.role.startsWith('open-') ? assignment.taskId : assignment.questionTaskId) && task.chatId === assignment.chatId && task.botId === assignment.botId && bot.id === assignment.botId, 'Role question assignment mismatch')
  need(!task.absent && task.messageId, 'Role question was never delivered; ask a new attempt')
  const chats = ctx.botChats(bot.name).filter(c => c.id === task.chatId && !c.home && (allowClosed || !c.closed))
  const asked = chats.length === 1 && ctx.mailbox(task.chatId).some(m => m.id === task.messageId && m.type === 'question' && m.to_handle === handle(task.chatId) && String(m.subject).includes(task.marker))
  need(asked, 'Fresh role chat marker not found')
}
export function inventory(ctx) {
  const issues = ctx.pages('issues?state=all&per_page=100').flat().filter(i => !i.pull_request)
  const prs = ctx.pages('pulls?state=all&per_page=100').flat()
  return { issues, prs }
}
export function sourceSnapshot(ctx) {
  const branch = ctx.gh('branches/dev')
  const commit = ctx.gh(`commits/${sha(branch.commit.sha)}`)
  const all = inventory(ctx)
  return { sha: commit.sha, tree: sha(commit.commit.tree.sha), inventory: {
    issues: all.issues.map(i => ({ number: i.number, title: i.title, state: i.state, url: i.html_url })),
    prs: all.prs.map(p => ({ number: p.number, title: p.title, state: p.state, head: p.head.sha, base: p.base.ref, url: p.html_url })),
  } }
}
export function gitIdentity(ctx, commit) {
  sha(commit)
  validateProject(ctx.cwd, ctx.reg)
  const result = spawnSync('git', ['rev-parse', `${commit}^{tree}`], { cwd: ctx.cwd, env: childEnvironment({}), shell: false, windowsHide: true, encoding: 'utf8', timeout: 15000 })
  need(result.status === 0, 'Commit/tree unavailable; fetch exact ref first')
  return { sha: commit, tree: sha(result.stdout.trim()) }
}
function dispatchObservation(ctx, assignment, config, settled) {
  const result = ctx.orca(['worker-show', '--dispatch', assignment.dispatchId])
  const dispatch = result.dispatch, worker = result.worker
  need(dispatch?.id === assignment.dispatchId && dispatch.taskId === assignment.taskId && (dispatch.task_id === undefined || dispatch.task_id === assignment.taskId) && dispatch.contractVersion === 1 && typeof dispatch.runId === 'string' && (!assignment.nativeRunId || dispatch.runId === assignment.nativeRunId), 'Native dispatch identity mismatch')
  const interrupted = settled === 'interrupted'
  need(!dispatch.retryOfDispatchId && !result.handedOnTo && (interrupted || !dispatch.terminationReason) && dispatch.hostScope?.kind === 'local' && dispatch.hostScope.hostId === 'local', 'Native dispatch retried/stopped/replaced or outside local host')
  if (interrupted) need(['failed', 'stopped'].includes(dispatch.status), 'Native dispatch is not failed/stopped')
  else if (settled) need(dispatch.status === 'completed' && worker?.state === 'succeeded' && worker.stage === 'settled', 'Native dispatch has not successfully completed')
  else need(dispatch.status === 'dispatched' && !dispatch.capabilityRevokedAt && ['ready', 'working'].includes(worker?.state) && !worker.lastError, 'Native dispatch is not active or capability was revoked')
  need(worker?.worktreeId?.startsWith(`${REPO_ID}::`), 'Worker outside registered project')
  validateProject(worker.worktreeId.slice(REPO_ID.length + 2), ctx.reg)
  need(worker.dispatchId === dispatch.id && worker.agentTerminalHandle === dispatch.assigneeHandle, 'Native worker dispatch/worktree identity mismatch')
  const bot = assertBot(ctx, config, assignment.role)
  need(bot.id === assignment.botId, 'Native role bot mismatch')
  const roleChats = ctx.botChats(bot.name).filter(c => c.id === assignment.chatId && !c.home && (interrupted || !c.closed))
  need(roleChats.length === 1, 'Role task must use its fresh, active bot chat')
  need(dispatch.assigneeHandle === assignment.workerId, 'Native worker identity mismatch')
  const target = gitIdentity(ctx, assignment.testedSha)
  need(target.tree === assignment.testedTree, 'Assignment Git tree mismatch')
  const binding = Object.fromEntries(['runId', 'roundId', 'taskId', 'dispatchId', 'workerId', 'questionTaskId', 'botId', 'chatId', 'role', 'attempt', 'testedSha', 'testedTree'].map(key => [key, assignment[key]]))
  Object.assign(binding, { nativeRunId: dispatch.runId, worktreeId: worker.worktreeId, assigneePaneKey: dispatch.assigneePaneKey || null, processIncarnation: dispatch.processIncarnation || null, retryOfDispatchId: dispatch.retryOfDispatchId || null })
  validateNativeBinding({ ...assignment, nativeRunId: dispatch.runId, nativeBinding: binding })
  return { ...result, binding }
}
export function assignmentObservation(ctx, assignment, config) { return dispatchObservation(ctx, assignment, config, false) }
export function interruptedAssignmentObservation(ctx, state, input) {
  const assignment = assignmentRecoveryGate(state, input)
  const result = dispatchObservation(ctx, assignment, state.config, 'interrupted')
  const pick = (value, keys) => Object.fromEntries(keys.map(key => [key, value?.[key]]))
  // Persist identity and exit evidence, not launch options, provider configuration or resource dumps.
  const observed = { binding: result.binding,
    dispatch: pick(result.dispatch, ['id', 'taskId', 'task_id', 'runId', 'contractVersion', 'assigneeHandle', 'assigneePaneKey', 'processIncarnation', 'retryOfDispatchId', 'hostScope', 'status', 'capabilityRevokedAt', 'terminationReason']),
    worker: pick(result.worker, ['dispatchId', 'agentTerminalHandle', 'worktreeId', 'state', 'stage']),
    projection: pick(result.projection, ['id', 'dispatchId', 'taskId', 'runId', 'host', 'workspace', 'stage', 'outcome', 'liveness', 'resource']),
    terminalResource: pick(result.terminalResource, ['originDispatchId', 'ownerDispatchId', 'worktreeId', 'terminalHandle', 'endpointIncarnation']),
    observation: pick(result.observation, ['status', 'exactWorker']), handedOnTo: result.handedOnTo || null }
  validateInterruption(assignment, observed)
  botTaskAssignment(ctx, state, assignment, true)
  return observed
}
function deliveredFeature(ctx, report, assignment) {
  const feature = report.feature
  need(feature && typeof feature.branch === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(feature.branch) && !['dev', 'test', 'prod', 'main'].includes(feature.branch), 'Delivered feature branch required')
  sha(feature.sha); sha(feature.tree)
  need(feature.sha !== assignment.testedSha, 'Delivered feature must differ from assignment input')
  const cwd = validateProject(assignment.nativeBinding.worktreeId.slice(REPO_ID.length + 2), ctx.reg)
  const git = args => {
    const result = spawnSync('git', args, { cwd, env: childEnvironment({}), shell: false, windowsHide: true, encoding: 'utf8', timeout: 15000 })
    need(!result.error && result.status === 0, 'Delivered feature Git identity/ancestry unavailable or conflicting')
    return result.stdout.trim()
  }
  git(['check-ref-format', '--branch', feature.branch])
  need(git(['symbolic-ref', '--short', 'HEAD']) === feature.branch && git(['rev-parse', 'HEAD^{commit}']) === feature.sha && git(['rev-parse', 'HEAD^{tree}']) === feature.tree, 'Delivered feature differs from registered worker branch/HEAD/tree')
  git(['merge-base', '--is-ancestor', assignment.testedSha, feature.sha])
  const remote = ctx.gh(`git/ref/heads/${feature.branch}`)
  need(remote.ref === `refs/heads/${feature.branch}` && remote.object?.type === 'commit' && remote.object.sha === feature.sha, 'Delivered feature remote branch head mismatch')
  return { branch: feature.branch, sha: feature.sha, tree: feature.tree, repo: REPO, worktreeId: assignment.nativeBinding.worktreeId, bindingDigest: digest(assignment.nativeBinding), reportDigest: digest(report) }
}
export function reportReceipt(ctx, report, messageId, state) {
  const r = state.rounds[report.roundId], w = report.role.startsWith('open-') ? r : report.baseline ? state.baseline : state.issues[String(report.issue)]
  const assignment = w?.assignments[`${report.role}:${report.attempt}`]
  need(assignment && r?.runId === report.runId, 'Unknown assignment or logical Run mismatch')
  validateNativeBinding(assignment)
  const result = dispatchObservation(ctx, assignment, state.config, true)
  need(digest(result.binding) === digest(assignment.nativeBinding), 'Completed native dispatch binding changed')
  botTaskAssignment(ctx, state, assignment)
  const messages = ctx.orca(['inbox', '--run', assignment.nativeRunId, '--limit', '1000']).messages
  need(Array.isArray(messages), 'Unsupported native inbox shape')
  const message = messages.find(m => m.id === messageId)
  need(message?.type === 'worker_done' && message.run_id === assignment.nativeRunId && message.from_handle === assignment.workerId, 'Exact native worker_done missing')
  const payload = typeof message.payload === 'string' ? JSON.parse(message.payload) : message.payload
  // Full native mail must carry the payload IDs as well as an exact sender pane
  // or process incarnation and the completed native dispatch.
  need((typeof result.dispatch.assigneePaneKey === 'string' && result.dispatch.assigneePaneKey.length > 0 && message.sender_pane_key === result.dispatch.assigneePaneKey) || (typeof result.dispatch.processIncarnation === 'string' && result.dispatch.processIncarnation.length > 0 && message.pointer_process_incarnation === result.dispatch.processIncarnation), 'worker_done pane/incarnation mismatch')
  need(payload?.taskId === report.taskId, 'worker_done task mismatch')
  need(payload?.dispatchId === report.dispatchId, 'worker_done dispatch mismatch')
  need(payload?.outcome === 'succeeded' && payload.protocolVersion === 1 && payload.verdict === report.verdict && payload.reportDigest === digest(report), 'Successful structured report digest missing or mismatched')
  const receipt = { type: 'worker_done', runId: report.runId, nativeRunId: assignment.nativeRunId, taskId: report.taskId, dispatchId: report.dispatchId, from: assignment.workerId, outcome: 'succeeded', messageId }
  if (report.role === 'close-dev' && report.verdict === 'PASS') {
    need(digest(roleReport(message.body)) === digest(report), 'Delivered feature report differs from native worker_done body')
    receipt.feature = deliveredFeature(ctx, report, assignment)
  }
  validateReport(report, assignment, receipt)
  return receipt
}
export function ciObservation(ctx, commit) {
  const info = ctx.gh(`commits/${sha(commit)}`)
  const checks = { check_runs: ctx.pages(`commits/${commit}/check-runs?per_page=100`).flatMap(p => p.check_runs) }
  need(info.sha === commit && info.commit?.tree?.sha, 'Native GitHub commit mismatch')
  const runs = checks.check_runs?.filter(c => c.app?.slug === 'github-actions' && c.head_sha === commit) || []
  // Select a complete CI run from its native details URL; never combine jobs from
  // different runs or accept a caller-provided required-check list.
  const ids = [...new Set(runs.map(c => c.details_url?.match(/\/actions\/runs\/(\d+)/)?.[1]).filter(Boolean))]
  const relevant = []
  for (const id of ids) {
    const run = ctx.gh(`actions/runs/${id}`)
    if (run.path !== '.github/workflows/ci.yml' || run.head_sha !== commit || run.repository?.full_name !== REPO) continue
    relevant.push({ id, run })
  }
  relevant.sort((a, b) => {
    const time = run => Date.parse(run.run_started_at || run.created_at || run.updated_at || '') || 0
    return time(b.run) - time(a.run) || (Number(b.run.run_attempt || 0) - Number(a.run.run_attempt || 0)) || (Number(b.id) - Number(a.id))
  })
  for (const { id, run } of relevant) {
    const jobs = { jobs: ctx.pages(`actions/runs/${id}/jobs?per_page=100`).flatMap(p => p.jobs) }
    const observation = { repo: REPO, sha: commit, tree: info.commit.tree.sha, runId: id, workflowPath: run.path, status: run.status, conclusion: run.conclusion, jobs: jobs.jobs.map(j => ({ name: j.name, status: j.status, conclusion: j.conclusion, headSha: j.head_sha })) }
    validateCI(observation, commit, info.commit.tree.sha)
    return observation
  }
  throw new Error('Required native CI run not found; unknown is not success')
}
export function claimEligibility(ctx, op, state) {
  const r = state.rounds[op.roundId]
  need(r?.type === 'Close' && Number.isSafeInteger(op.issue) && op.issue > 0 && typeof ctx.graphql === 'function', 'Native claim eligibility context unavailable')
  const fixingPrs = [], cursors = new Set(), numbers = new Set()
  let cursor, expectedCount, labels, evidence
  do {
    const result = ctx.graphql(op.issue, cursor)
    need(!result.errors?.length && result.data?.repository?.nameWithOwner === REPO, 'Native GraphQL eligibility unknown or repository mismatch')
    const item = result.data.repository.issue
    need(item?.number === op.issue && item.state === 'OPEN' && item.url === `https://github.com/${REPO}/issues/${op.issue}`, 'Native eligibility issue identity/state mismatch')
    const labelConnection = item.labels
    need(Array.isArray(labelConnection?.nodes) && labelConnection.pageInfo?.hasNextPage === false && labelConnection.totalCount === labelConnection.nodes.length && labelConnection.nodes.every(l => typeof l?.name === 'string'), 'Native eligibility labels incomplete')
    const observedLabels = labelConnection.nodes.map(l => l.name).sort()
    need(!labels || digest(labels) === digest(observedLabels), 'Native eligibility labels changed during pagination')
    labels = observedLabels; evidence = item.url
    const connection = item.closedByPullRequestsReferences
    need(Array.isArray(connection?.nodes) && Number.isSafeInteger(connection.totalCount) && connection.totalCount >= 0 && typeof connection.pageInfo?.hasNextPage === 'boolean', 'Native fixing PR eligibility incomplete')
    need(expectedCount === undefined || expectedCount === connection.totalCount, 'Native fixing PR inventory changed during pagination')
    expectedCount = connection.totalCount
    for (const pr of connection.nodes) {
      need(Number.isSafeInteger(pr?.number) && pr.number > 0 && pr.state === 'OPEN' && typeof pr.repository?.nameWithOwner === 'string' && pr.url === `https://github.com/${pr.repository.nameWithOwner}/pull/${pr.number}` && /^[a-f0-9]{40}$/.test(pr.headRefOid || ''), 'Native fixing PR head/identity unknown')
      const key = `${pr.repository.nameWithOwner}#${pr.number}`
      need(!numbers.has(key), 'Native fixing PR eligibility duplicate page')
      numbers.add(key); fixingPrs.push(pr)
    }
    if (!connection.pageInfo.hasNextPage) break
    cursor = connection.pageInfo.endCursor
    need(typeof cursor === 'string' && cursor && !cursors.has(cursor) && fixingPrs.length < expectedCount, 'Native fixing PR eligibility pagination incomplete')
    cursors.add(cursor)
  } while (true)
  need(fixingPrs.length === expectedCount, 'Native fixing PR eligibility incomplete')
  // GitHub ignores automatic closing links for non-default bases (our feature PRs
  // target dev). Also inspect the complete native PR inventory for explicit fixes
  // and persisted operation markers; an empty closing connection alone is unsafe.
  need(typeof ctx.pages === 'function', 'Complete native PR eligibility inventory unavailable')
  const pages = ctx.pages('pulls?state=all&per_page=100')
  need(Array.isArray(pages) && pages.length > 0 && pages.every(p => Array.isArray(p) && p.length <= 100), 'Native PR eligibility inventory incomplete')
  const openPrInventory = [], seen = new Set()
  for (const pr of pages.flat()) {
    need(Number.isSafeInteger(pr?.number) && !seen.has(pr.number) && ['open', 'closed'].includes(pr.state), 'Native PR eligibility inventory malformed/duplicate')
    seen.add(pr.number)
    if (pr.state !== 'open') continue
    need(pr.base?.repo?.full_name === REPO && typeof pr.base.ref === 'string' && pr.base.ref && /^[a-f0-9]{40}$/.test(pr.head?.sha || '') && (typeof pr.body === 'string' || pr.body === null) && pr.html_url === `https://github.com/${REPO}/pull/${pr.number}`, 'Native open PR head/identity unknown')
    const item = { number: pr.number, state: 'OPEN', url: pr.html_url, headRefOid: pr.head.sha, baseRef: pr.base.ref, repo: REPO, body: pr.body || '' }
    openPrInventory.push(item)
    const marker = Object.values(state.intents).some(intent => intent.kind === 'feature-pr' && intent.issue === op.issue && intent.marker && item.body.includes(intent.marker))
    if ((fixesIssue(item.body, op.issue) || marker) && !numbers.has(`${REPO}#${pr.number}`)) fixingPrs.push(item)
  }
  const eligibility = { repo: REPO, issue: op.issue, roundId: r.roundId, runId: r.runId, revision: state.revision, snapshotDigest: digest(r.snapshot), complete: true, issueState: 'OPEN', labels, fixingPrs, inventoryComplete: true, openPrInventory }
  return { status: 'PRESENT', issue: op.issue, evidence, eligible: !labels.some(l => ['blocked', 'loop:blocked'].includes(l.trim().toLowerCase())) && !fixingPrs.length, eligibility }
}
export function promotionPRIntent(ctx, state, input) {
  const spec = PROMOTION_PRS[input.kind]
  need(spec, 'Unknown promotion PR kind')
  const source = ctx.gh(`branches/${spec.headRef}`).commit.sha, base = ctx.gh(`branches/${spec.baseRef}`).commit.sha
  const head = ctx.gh(`commits/${sha(source)}`), baseCommit = ctx.gh(`commits/${sha(base)}`)
  need(head.sha === source && baseCommit.sha === base, 'Native promotion branch commit identity mismatch')
  const target = { ...spec, headSha: source, headTree: sha(head.commit.tree.sha), baseSha: base, baseTree: sha(baseCommit.commit.tree.sha) }
  const ci = ciObservation(ctx, source)
  const title = `Promote ${spec.headRef} to ${spec.baseRef}`
  const body = JSON.stringify({ roundId: input.roundId, issue: input.issue, ...target, ci }, null, 2)
  for (const key of Object.keys(target)) if (input[key] !== undefined) need(input[key] === target[key], `Native promotion identity differs: ${key}`)
  const request = { ...input, ...target, ci, title, body }
  operationGate(state, request)
  return request
}
function promotionPR(ctx, op, pr) {
  need(pr?.state === 'open' && pr.head?.repo?.full_name === REPO && pr.base?.repo?.full_name === REPO && pr.head.sha === op.headSha && pr.head.ref === op.headRef && pr.base.ref === op.baseRef && pr.base.sha === op.baseSha && pr.body?.includes(op.marker), 'Promotion PR exact head/base/marker identity changed')
  const commit = ctx.gh(`commits/${sha(pr.head.sha)}`)
  need(commit.sha === op.headSha && commit.commit.tree.sha === op.headTree, 'Promotion PR head tree changed')
}
export function reconcileObservation(ctx, op, state) {
  if (op.kind === 'role-question') return roleChat(ctx, state, op)
  if (op.kind === 'claim') {
    return claimEligibility(ctx, op, state)
  }
  if (PROMOTION_PRS[op.kind]) {
    const all = inventory(ctx), found = all.prs.filter(pr => pr.body?.includes(op.marker))
    need(found.length <= 1, 'Duplicate promotion PR operation marker; human reconciliation required')
    if (found.length) {
      const pr = ctx.gh(`pulls/${found[0].number}`)
      promotionPR(ctx, op, pr)
      return { key: op.key, status: 'PRESENT', pr: pr.number, headSha: op.headSha, headTree: op.headTree, baseSha: op.baseSha, baseTree: op.baseTree, baseRef: op.baseRef, headRef: op.headRef, marker: op.marker, evidence: pr.html_url }
    }
    need(!all.prs.some(pr => pr.state === 'open' && pr.base?.ref === op.baseRef && pr.head?.ref === op.headRef), 'Conflicting existing native promotion PR; reconcile its owner instead of creating a second PR')
    need(ctx.gh(`branches/${op.headRef}`).commit.sha === op.headSha && ctx.gh(`branches/${op.baseRef}`).commit.sha === op.baseSha, 'Native promotion source/base branch changed before creation')
    ciObservation(ctx, op.headSha)
    return { key: op.key, status: 'ABSENT', evidence: 'native complete paginated promotion PR inventory' }
  }
  if (op.kind === 'issue-create') {
    const pages = ctx.pages('issues?state=all&per_page=100')
    need(Array.isArray(pages) && pages.length > 0 && pages.every(page => Array.isArray(page) && page.length <= 100), 'Native issue inventory incomplete')
    const seen = new Set(), found = []
    for (const item of pages.flat()) {
      need(Number.isSafeInteger(item?.number) && item.number > 0 && !seen.has(item.number) && ['open', 'closed'].includes(item.state), 'Native issue inventory malformed/duplicate')
      seen.add(item.number)
      need((typeof item.body === 'string' || item.body === null) && item.html_url === `https://github.com/${REPO}/${item.pull_request ? 'pull' : 'issues'}/${item.number}`, 'Native issue inventory body/identity unknown')
      if (!item.pull_request && item.body?.includes(op.marker)) found.push(item)
    }
    need(found.length <= 1, 'Duplicate operation marker; human reconciliation required')
    const proof = { key: op.key, marker: op.marker, repo: REPO, revision: state.revision, complete: true }
    return found.length
      ? { ...proof, status: 'PRESENT', evidence: found[0].html_url, issue: found[0].number }
      : { ...proof, status: 'ABSENT', evidence: 'native GitHub complete paginated issue inventory (all states)' }
  }
  if (op.kind === 'feature-pr') {
    const list = inventory(ctx).prs
    const found = list.filter(i => i.body?.includes(op.marker))
    need(found.length <= 1, 'Duplicate operation marker; human reconciliation required')
    if (!found.length) return { key: op.key, status: 'ABSENT', evidence: 'native GitHub complete paginated inventory' }
    const item = found[0]
    if (op.kind === 'feature-pr') need(item.head?.sha === op.headSha && item.base?.ref === 'dev', 'Existing PR identity mismatch')
    return { key: op.key, status: 'PRESENT', evidence: item.html_url, issue: item.number }
  }
  if (['merge-feature', 'promote-test', 'promote-prod', 'promote-main'].includes(op.kind)) {
    need(Number.isSafeInteger(op.pr) && op.pr > 0, 'Existing native PR number required before merge')
    const pr = ctx.gh(`pulls/${op.pr}`)
    const base = { 'merge-feature': 'dev', 'promote-test': 'test', 'promote-prod': 'prod', 'promote-main': 'main' }[op.kind]
    need(pr.base?.ref === base && pr.base.repo.full_name === REPO && pr.head?.sha === op.headSha, 'PR base/head identity changed')
    if (op.kind !== 'merge-feature') need(pr.head.repo?.full_name === REPO && pr.head.ref === op.headRef && pr.body?.includes(state.intents[op.creationIntentId].marker), 'Promotion PR source/marker identity changed')
    if (pr.merged === true) {
      const commit = ctx.gh(`commits/${sha(pr.merge_commit_sha)}`)
      need(commit.sha === pr.merge_commit_sha, 'Native merged commit identity mismatch')
      return { key: op.key, status: 'PRESENT', sha: commit.sha, tree: commit.commit.tree.sha, evidence: pr.html_url }
    }
    if (pr.state === 'open') {
      if (op.kind !== 'merge-feature') promotionPR(ctx, { ...op, marker: state.intents[op.creationIntentId].marker }, pr)
      return { key: op.key, status: 'ABSENT', evidence: pr.html_url }
    }
    return { key: op.key, status: 'UNKNOWN', evidence: pr.html_url }
  }
  if (op.kind === 'close-issue') {
    const item = ctx.gh(`issues/${op.issue}`)
    return { key: op.key, status: item.state === 'closed' ? 'PRESENT' : 'ABSENT', evidence: item.html_url }
  }
  throw new Error('Canonical release reconciliation required; no implicit retry')
}
