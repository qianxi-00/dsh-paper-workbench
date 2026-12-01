import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { REPO, REPO_ID, CLAIM_ELIGIBILITY_QUERY, PROMOTION_PRS, need, sha, digest, fixesIssue, validateCI, releaseDispatchIdentity } from './protocol.mjs'
import { operationGate } from './state.mjs'
import { ORCA, runControlled, childEnvironment, validateProject } from './env.mjs'

export function nativeContext(config, reg, values, cwd = config.source) {
  const run = (command, args) => JSON.parse(runControlled({ cwd, registration: reg, values, command, args }))
  const gh = endpoint => run('gh', ['api', `repos/${REPO}/${endpoint}`])
  const pages = endpoint => run('gh', ['api', `repos/${REPO}/${endpoint}`, '--paginate', '--slurp'])
  const graphql = (issue, cursor) => run('gh', ['api', 'graphql', '--method', 'GET', '-f', `query=${CLAIM_ELIGIBILITY_QUERY}`, '-F', `issue=${issue}`, ...(cursor ? ['-f', `cursor=${cursor}`] : [])])
  const orca = args => { const result = run(ORCA, ['orchestration', ...args, '--json', '--full']); need(result.ok, 'Native Orca command refused'); return result.result }
  const botList = () => { const result = run(ORCA, ['bot', 'list', '--json']); need(result.ok, 'Native bot list unavailable'); return result.result.bots }
  const botChats = name => { const result = run(ORCA, ['bot', 'chats', '--bot', name, '--all', '--json']); need(result.ok && Array.isArray(result.result.chats), 'Native bot chat inventory unavailable'); return result.result.chats }
  const chatHistory = id => { const result = run(ORCA, ['agent', 'read', `orca_session_id:${id}`, '--limit', '100', '--json']); need(result.ok, 'Native leader chat history unavailable'); return result.result }
  return { cwd, reg, values, gh, pages, graphql, orca, botList, botChats, chatHistory }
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
export function verifyLeaderChat(ctx, config, sessionId, state, roundId, type) {
  const expected = assertBot(ctx, config, 'leader')
  const chat = ctx.botChats(expected.name).find(c => c.id === sessionId)
  need(chat && !chat.home && !chat.closed, 'Leader must run in a fresh, active bot chat')
  if (state) need(!Object.values(state.rounds).some(r => r.leaderSessionId === sessionId && r.roundId !== roundId), 'Leader fresh chat already used by another round')
  const bound = state?.rounds[roundId]
  if (bound) { need(bound.leaderSessionId === sessionId && bound.leaderObservation?.chatId === sessionId, 'Stored native leader launch binding missing'); return chat }
  need(['Open', 'Close'].includes(type) && typeof ctx.chatHistory === 'function', 'Native fresh leader launch history unavailable')
  const history = ctx.chatHistory(sessionId)
  need(history?.orcaSessionId === sessionId && history.kind === 'chat' && history.limited === false && Array.isArray(history.entries), 'Native fresh leader launch history incomplete')
  const messages = history.entries.filter(e => e.kind === 'message' && ['user', 'assistant'].includes(e.role))
  const marker = `orca-loop/launch/v1:${config.automations[type]}:${type}`
  need(history.state === 'working' && messages.filter(m => m.role === 'user').length === 1 && messages[0]?.role === 'user' && typeof messages[0].text === 'string' && messages[0].text.includes(marker) && !chat.lastSaid, 'Leader chat contains prior conversation or lacks the native initial launch marker')
  chat.launch = { chatId: sessionId, botId: expected.id, type, automationId: config.automations[type], messageDigest: digest(messages[0]), marker }
  return chat
}
export function leaderLaunch(ctx, state, input) {
  const chat = verifyLeaderChat(ctx, state.config, input.leaderSessionId, state, `round-${input.leaderSessionId}`, input.type)
  const existing = state.rounds[`round-${input.leaderSessionId}`]
  return { ...input, eventId: input.leaderSessionId, runId: `run-${input.leaderSessionId}`, roundId: `round-${input.leaderSessionId}`, leaderObservation: existing?.leaderObservation || chat.launch }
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
    : `Close question identity: questionTaskId=${taskId}; botId=${bot.id}; chatId=this fresh role bot question chat, resolved after native send; role=${role}; attempt=${op.attempt}. Dispatch a child worker with native Orca worker-start and copy taskId, dispatchId and workerId only from its actual Orca dispatch receipt. Keep this question's chatId, botId and attempt in the structured report; link questionTaskId=${taskId}. Never fabricate worker_done, worker identity, task/dispatch IDs, or replace the child identity with the role bot.`
  return [
    `Loop v3 task role: ${role}; run=${r.runId}; round=${r.roundId}; ${role.startsWith('open-') ? `task=${taskId}; dispatch=${dispatchId}; ` : ''}attempt=${op.attempt}.`,
    `Operation marker ${op.marker}; include this exact marker in your JSON response.`,
    identityInstructions,
    `Report the exact tested SHA/tree; for this target use testedSha=${target.testedSha || r.snapshot?.sha || ''}; testedTree=${target.testedTree || r.snapshot?.tree || ''}.`,
    'Use only the following fixed snapshot and cite supplied issue/PR links as evidence. Do not create/modify/close GitHub issues or PRs. Return exactly one JSON object: {protocolVersion:1,runId,roundId,taskId,dispatchId,workerId,chatId,botId,role,attempt,questionTaskId,testedSha,testedTree,verdict:"PASS"|"FAIL"|"BLOCKED",checks:[{name,status,evidence}],evidence:[...],notRun:[...],nextAction,findings:[{fingerprint,title,evidence:[...],relatedIssueNumbers:[]}]} .',
    JSON.stringify({ snapshot: r.snapshot, issue: r.issue ? ctx.gh(`issues/${r.issue}`) : null, target }),
  ].join('\n')
}
export function chatQuestion(ctx, state, op) {
  const role = op.role, bot = assertBot(ctx, state.config, role)
  verifyLeaderChat(ctx, state.config, op.fromSessionId, state, op.roundId)
  const prompt = buildRolePrompt(ctx, state, op, bot)
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-question-'))
  const file = path.join(temp, 'question.txt')
  try {
    fs.writeFileSync(file, prompt, { mode: 0o600 })
    const result = spawnSync(ORCA, ['orchestration', 'send', '--from', `orca_session_id:${op.fromSessionId}`, '--to', `bot:${bot.name}`, '--chat', 'new', '--type', 'question', '--subject', `[${role}] ${op.roundId} ${op.marker}`, '--body-file', file, '--json'], { cwd: ctx.cwd, env: childEnvironment(ctx.values), shell: false, windowsHide: true, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 })
    need(!result.error && result.status === 0, 'Bot question send failed; reconcile native chats before retry')
    return true
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}
function roleChat(ctx, state, op) {
  const bot = assertBot(ctx, state.config, op.role)
  const matches = ctx.botChats(bot.name).filter(c => !c.home && c.lastAsked?.includes(op.marker))
  need(matches.length <= 1, 'Duplicate role question marker; manual reconciliation required')
  return matches[0] ? { key: op.key, status: 'PRESENT', evidence: `orca bot chats ${bot.name}`, chatId: matches[0].id, botId: bot.id, closed: matches[0].closed === true } : { key: op.key, status: 'ABSENT', evidence: `orca bot chats ${bot.name}` }
}
export function botAnswerReceipt(ctx, state, report) {
  const r = state.rounds[report.roundId], bot = assertBot(ctx, state.config, report.role)
  const task = r.roleTasks[`${report.role}:${report.attempt}`]
  need(task && report.taskId === task.taskId && report.dispatchId === task.dispatchId && report.workerId === bot.id && report.chatId === task.chatId, 'Bot answer task/chat identity mismatch')
  const chats = ctx.botChats(bot.name).filter(c => c.id === task.chatId && !c.closed)
  need(chats.length === 1, 'Fresh role chat unavailable')
  let observed
  try { observed = JSON.parse(chats[0].lastSaid) } catch { throw new Error('Role bot has not returned the required JSON report') }
  need(digest(observed) === digest(report), 'Caller report differs from native role bot answer')
  return { type: 'bot-answer', messageId: `bot-answer:${digest({ taskId: task.taskId, dispatchId: task.dispatchId, from: bot.id, chatId: task.chatId, report: observed })}`, taskId: task.taskId, dispatchId: task.dispatchId, from: bot.id, chatId: task.chatId }
}
export function botTaskAssignment(ctx, state, assignment) {
  const r = state.rounds[assignment.roundId]
  const work = assignment.role.startsWith('open-') ? r : assignment.baseline ? state.baseline : state.issues[String(assignment.issue)]
  const bot = assertBot(ctx, state.config, assignment.role)
  const task = work?.roleTasks?.[`${assignment.role}:${assignment.attempt}`]
  need(task && task.taskId === assignment.taskId && task.chatId === assignment.chatId && task.botId === assignment.botId && bot.id === assignment.botId, 'Role question assignment mismatch')
  const chats = ctx.botChats(bot.name).filter(c => c.id === task.chatId && !c.home && !c.closed && c.lastAsked?.includes(task.marker))
  need(chats.length === 1, 'Fresh role chat marker not found')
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
export function assignmentObservation(ctx, assignment, config) {
  const result = ctx.orca(['worker-show', '--dispatch', assignment.dispatchId])
  const dispatch = result.dispatch, worker = result.worker
  need(dispatch?.id === assignment.dispatchId && dispatch.runId === assignment.runId && dispatch.taskId === assignment.taskId && !dispatch.capabilityRevokedAt, 'Native dispatch identity mismatch')
  need(worker?.worktreeId?.startsWith(`${REPO_ID}::`), 'Worker outside registered project')
  const bot = assertBot(ctx, config, assignment.role)
  const roleChats = ctx.botChats(bot.name).filter(c => c.id === assignment.chatId && !c.home && !c.closed)
  need(roleChats.length === 1, 'Role task must use its fresh, active bot chat')
  need(dispatch.assigneeHandle === assignment.workerId || `orca_session_id:${dispatch.assigneeOrcaSessionId}` === assignment.workerId, 'Native worker identity mismatch')
  const target = gitIdentity(ctx, assignment.testedSha)
  need(target.tree === assignment.testedTree, 'Assignment Git tree mismatch')
  return result
}
export function reportReceipt(ctx, report, messageId, state) {
  const result = assignmentObservation(ctx, report, state.config)
  need(result.dispatch.status === 'completed', 'Dispatched task has not completed')
  const messages = ctx.orca(['inbox', '--run', report.runId, '--limit', '1000']).messages
  need(Array.isArray(messages), 'Unsupported native inbox shape')
  const message = messages.find(m => m.id === messageId)
  need(message?.type === 'worker_done' && message.run_id === report.runId && message.from_handle === report.workerId, 'Exact native worker_done missing')
  const payload = typeof message.payload === 'string' ? JSON.parse(message.payload) : message.payload
  // Exact sender pane + completed native dispatch prove worker_done; if the host
  // exposes payload IDs, they must agree as an additional boundary.
  need(message.sender_pane_key === result.dispatch.assigneePaneKey || message.pointer_process_incarnation === result.dispatch.processIncarnation, 'worker_done pane/incarnation mismatch')
  need(payload?.taskId === report.taskId, 'worker_done task mismatch')
  need(payload?.dispatchId === report.dispatchId, 'worker_done dispatch mismatch')
  need(payload?.protocolVersion === 1 && payload.verdict === report.verdict && payload.reportDigest === digest(report), 'Structured report digest missing or mismatched')
  return { type: 'worker_done', runId: report.runId, taskId: report.taskId, dispatchId: report.dispatchId, from: report.workerId, outcome: 'succeeded', messageId }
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
  if (['issue-create', 'feature-pr'].includes(op.kind)) {
    const all = inventory(ctx)
    const list = op.kind === 'issue-create' ? all.issues : all.prs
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
