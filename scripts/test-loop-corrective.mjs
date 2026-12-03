#!/usr/bin/env node
import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import fs, { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import childProcess, { execFileSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { fileURLToPath } from 'node:url'
import { initial, transition, transaction, operationGate, issueCreationPayload, read, ROLE_SEND_SETTLE_MS } from './loop/state.mjs'
import { reconcileObservation, botAnswerReceipt, botTaskAssignment, verifyLeaderChat } from './loop/native.mjs'
import * as native from './loop/native.mjs'
import { gitHubWriteArgs, runControlled, writeGitHub, LIBRARY, ORCA } from './loop/env.mjs'
import { PROJECT, REPO, REPO_ID, ROLE_BOTS, AUTOMATIONS, REQUIRED_CHECKS, CLAIM_ELIGIBILITY_QUERY, digest, validateSendFailure } from './loop/protocol.mjs'
import { main, executeRoleQuestion } from './loop/runtime.mjs'

const sha = 'a'.repeat(40), tree = 'b'.repeat(40), issue = 900001
const config = { project: PROJECT, repoId: REPO_ID, source: 'C:/Users/15146/Job Coding/dsh-paper-workbench', roles: ROLE_BOTS, automations: AUTOMATIONS }
const trigger = (id, type = 'Close', inventory = { issues: [], prs: [] }) => { const automationId = AUTOMATIONS[type], marker = `orca-loop/launch/v1:${automationId}:${type}`; return { type, eventId: id, roundId: `round-${id}`, runId: `run-${id}`, automationId, leaderSessionId: id, leaderObservation: { chatId: id, botId: ROLE_BOTS.leader.id, type, automationId, messageDigest: digest({ fixture: id }), marker, historyProof: { limited: false, entryCount: 1, shortenedTools: 0 }, automationLaunch: { executionId: `execution-${id}`, automationId, chatId: id, botId: ROLE_BOTS.leader.id, marker, trigger: 'manual', status: 'completed', outputComplete: true, outputPending: false, createdAt: 1, startedAt: 2, dispatchedAt: 3, launchedAt: 4, promptDigest: digest({ prompt: marker }) } }, snapshot: { sha, tree, inventory } } }
const closeState = () => transition(initial(config), 'trigger', trigger('close'))
const claim = { kind: 'claim', issue, roundId: 'round-close' }
// Native Orca mail rows as `orchestration inbox --terminal orca_session_id:<chat> --limit 100 --json --full` returns them.
const handleOf = id => `orca_session_id:${id}`
const questionMail = (op, chatId, from = op.fromSessionId, id = `msg-q-${chatId}`) => ({ id, type: 'question', from_handle: handleOf(from), to_handle: handleOf(chatId), subject: `[${op.role}] ${op.roundId} ${op.marker}`, body: 'question', payload: '{}' })
const answerMail = (botName, chatId, leaderId, questionId, body, id = `msg-a-${chatId}`) => ({ id, type: 'status', from_handle: handleOf(chatId), to_handle: handleOf(leaderId), thread_id: questionId, subject: 'Re: question', body, payload: JSON.stringify({ requestId: questionId, botAnswer: { from: botName } }) })
function nativeFixture({ labels = [], prs = [], connection = {}, issueOverrides = {}, errors } = {}) {
  const calls = []
  const item = { number: issue, state: 'open', html_url: `https://github.com/${REPO}/issues/${issue}`, labels: labels.map(name => ({ name })) }
  const linked = { totalCount: prs.length, nodes: prs, pageInfo: { hasNextPage: false, endCursor: null }, ...connection }
  return { calls, pages(endpoint) { calls.push(endpoint); return [[]] }, gh(endpoint) { calls.push(endpoint); return item }, graphql(number, cursor) {
    calls.push({ number, cursor })
    return { errors, data: { repository: { nameWithOwner: REPO, issue: { number: issue, state: 'OPEN', url: item.html_url, labels: { totalCount: labels.length, nodes: labels.map(name => ({ name })), pageInfo: { hasNextPage: false, endCursor: null } }, closedByPullRequestsReferences: linked, ...issueOverrides } } } }
  } }
}
for (const label of ['blocked', 'loop:blocked']) test(`native blocked label ${label} excludes a new claim`, () => {
  const state = closeState(), ctx = nativeFixture({ labels: [label] })
  const nativeIssue = reconcileObservation(ctx, claim, state)
  assert.equal(nativeIssue.eligible, false)
  assert.throws(() => transition(state, 'claim', { ...claim, nativeIssue }), /eligib|blocked/i)
  assert.equal(state.issues[issue], undefined)
})
test('known active native fixing PR excludes a new claim, including later pages', () => {
  const pr = { number: 123, state: 'OPEN', url: `https://github.com/${REPO}/pull/123`, headRefOid: sha, repository: { nameWithOwner: REPO } }
  const ctx = nativeFixture({ prs: [pr] }), state = closeState()
  const nativeIssue = reconcileObservation(ctx, claim, state)
  assert.equal(nativeIssue.eligible, false)
  assert.deepEqual(nativeIssue.eligibility.fixingPrs.map(p => p.number), [123])
  assert.throws(() => transition(state, 'claim', { ...claim, nativeIssue }), /eligib|fixing/i)
  const paged = nativeFixture({ prs: [pr], connection: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'next' } } })
  const first = paged.graphql.bind(paged)
  paged.graphql = (number, cursor) => cursor ? ctx.graphql(number, cursor) : first(number, cursor)
  assert.equal(reconcileObservation(paged, claim, state).eligible, false)
  assert.equal(paged.calls.filter(c => typeof c === 'object').length, 1)
  assert.equal(ctx.calls.some(c => c.cursor === 'next'), true)
})
test('unknown/incomplete native eligibility fails closed', () => {
  for (const ctx of [
    { gh: () => ({ number: issue, state: 'open', html_url: 'fixture:untrusted', labels: [] }) },
    nativeFixture({ connection: { totalCount: 1 } }),
    nativeFixture({ connection: { pageInfo: { hasNextPage: true, endCursor: null } } }),
    nativeFixture({ issueOverrides: { labels: null } }),
    nativeFixture({ errors: [{ message: 'permission denied' }] }),
    nativeFixture({ prs: [{ number: 123, state: 'OPEN', repository: { nameWithOwner: REPO } }] }),
  ]) assert.throws(() => reconcileObservation(ctx, claim, closeState()), /eligib|incomplete|unknown|native|GraphQL|head/i)
})
// Answers `gh api` argv the way GitHub did on 2026-12-01: GraphQL runs only over POST and a GET is answered
// with the introspection schema; REST --paginate --slurp prints an array of pages.
function githubAnswer(args, graphql, pages = {}) {
  const flag = args.indexOf('--method')
  const method = flag >= 0 ? args[flag + 1] : args.some(a => a === '-f' || a === '-F') ? 'POST' : 'GET'
  if (args[1] === 'graphql') return method === 'POST' ? graphql : { data: { __schema: { queryType: { name: 'Query' }, mutationType: { name: 'Mutation' }, subscriptionType: null, types: [], directives: [] } } }
  if (method === 'GET' && args.at(-2) === '--paginate' && args.at(-1) === '--slurp') return pages[args[1]]
}
test('claim eligibility reaches GitHub GraphQL as POST through the controlled gh argv; a GET answer fails closed', () => {
  const cwd = fileURLToPath(new URL('..', import.meta.url)), values = { GH_TOKEN: 'fixture-gh-token' }
  const reg = { ...config, source: cwd, registered: [{ repoId: REPO_ID, projectId: PROJECT, hostId: 'local', path: cwd }] }
  const graphql = { data: { repository: { nameWithOwner: REPO, issue: { number: issue, state: 'OPEN', url: `https://github.com/${REPO}/issues/${issue}`, labels: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }, closedByPullRequestsReferences: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } }
  const pulls = `repos/${REPO}/pulls?state=all&per_page=100`
  const pr = (number, state, body) => ({ number, state, body, html_url: `https://github.com/${REPO}/pull/${number}`, head: { sha }, base: { ref: 'dev', repo: { full_name: REPO } } })
  const calls = [], realSpawnSync = childProcess.spawnSync
  // Only the gh child is faked; the controlled adapter still runs its real git project checks.
  childProcess.spawnSync = (command, args, options) => {
    if (command !== 'gh') return realSpawnSync(command, args, options)
    calls.push(args)
    const body = githubAnswer(args, graphql, { [pulls]: [[pr(125, 'open', 'Fixes #12'), pr(124, 'closed', null)]] })
    return body === undefined ? { status: 1, stdout: '', stderr: 'fake gh: unexpected request' } : { status: 0, stdout: JSON.stringify(body), stderr: '' }
  }
  syncBuiltinESMExports()
  try {
    const ctx = native.nativeContext(config, reg, values, cwd)
    const observation = reconcileObservation(ctx, claim, closeState())
    assert.deepEqual([observation.status, observation.eligible, observation.eligibility.openPrInventory.map(p => p.number)], ['PRESENT', true, [125]])
    const query = ['api', 'graphql', '--method', 'POST', '-f', `query=${CLAIM_ELIGIBILITY_QUERY}`, '-F', `issue=${issue}`]
    assert.deepEqual(calls, [query, ['api', pulls, '--paginate', '--slurp']])
    ctx.graphql(issue, 'Y3Vyc29yOnYyOpHOAAAAAQ==')
    assert.deepEqual(calls.at(-1), [...query, '-f', 'cursor=Y3Vyc29yOnYyOpHOAAAAAQ=='])
    const get = ['api', 'graphql', '--method', 'GET', ...query.slice(4)]
    assert.throws(() => runControlled({ cwd, registration: reg, values, command: 'gh', args: get }), /not in controlled allowed set/)
    assert.throws(() => reconcileObservation({ ...ctx, graphql: () => githubAnswer(get, graphql) }, claim, closeState()), /GraphQL eligibility unknown/)
    assert.equal(calls.length, 3)
  } finally {
    childProcess.spawnSync = realSpawnSync
    syncBuiltinESMExports()
  }
})
test('dev fixing PR is excluded even when default-branch native closing links are empty', () => {
  const state = closeState(), ctx = nativeFixture()
  const pr = { number: 125, state: 'open', html_url: `https://github.com/${REPO}/pull/125`, body: `Fixes #${issue}`, head: { sha }, base: { ref: 'dev', repo: { full_name: REPO } } }
  ctx.pages = endpoint => { ctx.calls.push(endpoint); return [[pr]] }
  const observation = reconcileObservation(ctx, claim, state)
  assert.equal(observation.eligible, false)
  assert.equal(observation.eligibility.openPrInventory.length, 1)
  assert.equal(ctx.calls.includes('pulls?state=all&per_page=100'), true)
  assert.throws(() => transition(state, 'claim', { ...claim, nativeIssue: observation }), /eligib|fixing/i)
  for (const body of [`Fixes #12, #${issue}`, `Resolves https://github.com/${REPO}/issues/${issue}`, `Closes ${REPO}#${issue}`]) {
    const linked = nativeFixture(); linked.pages = () => [[{ ...pr, body }]]
    assert.equal(reconcileObservation(linked, claim, state).eligible, false)
  }
  const unknown = nativeFixture()
  unknown.pages = () => [[{ ...pr, body: '', head: null }]]
  assert.throws(() => reconcileObservation(unknown, claim, state), /head|incomplete|unknown/i)
  for (const pages of [undefined, [], [pr]]) {
    const incomplete = nativeFixture(); incomplete.pages = () => pages
    assert.throws(() => reconcileObservation(incomplete, claim, state), /incomplete|unavailable/i)
  }
  const marked = nativeFixture(), owned = structuredClone(state)
  owned.intents.existing = { kind: 'feature-pr', issue, marker: '<!-- native-operation-marker -->' }
  marked.pages = () => [[], [{ ...pr, body: owned.intents.existing.marker }]]
  assert.equal(reconcileObservation(marked, claim, owned).eligible, false)
})
test('eligible native evidence binds repo/issue/round/run/snapshot/revision and atomic CAS; owner resume survives later exclusions', () => {
  const state = closeState(), nativeIssue = reconcileObservation(nativeFixture(), claim, state)
  assert.equal(nativeIssue.eligible, true)
  for (const changed of [{ repo: 'other/repo' }, { issue: 1 }, { roundId: 'other' }, { runId: 'other' }, { revision: 20 }, { snapshotDigest: 'changed' }, { complete: false }, { inventoryComplete: false }, { openPrInventory: null }]) {
    assert.throws(() => transition(state, 'claim', { ...claim, nativeIssue: { ...nativeIssue, eligibility: { ...nativeIssue.eligibility, ...changed } } }), /eligib|identity|revision|complete|snapshot/i)
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), 'loop-corrective-cas-'))
  try {
    transaction(dir, undefined, 'init', config)
    const ready = transaction(dir, 0, 'trigger', trigger('close'))
    const evidence = reconcileObservation(nativeFixture(), claim, ready)
    const owned = transaction(dir, ready.revision, 'claim', { ...claim, nativeIssue: evidence })
    assert.equal(owned.issues[issue].stage, 'DEVELOPING')
    assert.throws(() => transaction(dir, ready.revision, 'claim', { ...claim, nativeIssue: evidence }), /CAS_CONFLICT/)
    owned.issues[issue].stage = 'BLOCKED'; owned.issues[issue].resumeStage = 'DEVELOPING'
    owned.issues[issue].blocker = 'fixture external blocker'
    const resumed = transition(owned, 'resume', { issue, evidence: 'fixture:unblocked', nextAction: 'continue original owner' })
    assert.equal(resumed.issues[issue].ownerRunId, 'run-close')
    assert.equal(resumed.issues[issue].stage, 'DEVELOPING')
    const later = transition(resumed, 'trigger', trigger('later'))
    assert.throws(() => transition(later, 'claim', { ...claim, roundId: 'round-later', nativeIssue: reconcileObservation(nativeFixture(), { ...claim, roundId: 'round-later' }, later) }), /owner|resume/i)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

function openState(aFindings, bFindings, inventory) {
  let state = transition(initial(config), 'trigger', trigger('open', 'Open', inventory))
  for (const [role, findings] of [['open-a', aFindings], ['open-b', bFindings]]) {
    const bot = config.roles[role], question = { id: `question-${role}`, kind: 'role-question', role, attempt: 1, roundId: 'round-open', actor: 'leader', fromSessionId: 'open' }
    state = transition(state, 'intent', question)
    state = transition(state, 'reconcile', { id: question.id, observation: { key: state.intents[question.id].key, status: 'PRESENT', evidence: 'fixture:native-chat', botId: bot.id, chatId: `chat-${role}`, messageId: `msg-q-chat-${role}` } })
    const assignment = { protocolVersion: 1, role, roundId: 'round-open', runId: 'run-open', attempt: 1, taskId: question.id, dispatchId: question.id, workerId: bot.id, botId: bot.id, chatId: `chat-${role}`, testedSha: sha, testedTree: tree }
    state = transition(state, 'assign', assignment)
    const report = { ...assignment, verdict: 'PASS', checks: [{ name: 'native snapshot review', status: 'success', evidence: `fixture:${role}` }], evidence: [`fixture:report-${role}`], notRun: [], nextAction: 'leader merge', findings }
    const ctx = { botList: () => [{ ...bot, paused: false }], botChats: () => [{ id: report.chatId, home: false, closed: false }], mailbox: id => id === 'open' ? [answerMail(bot.name, report.chatId, 'open', `msg-q-chat-${role}`, JSON.stringify(report))] : [] }
    const receipt = botAnswerReceipt(ctx, state, report)
    state = transition(state, 'report', { report, receipt })
  }
  return state
}
const finding = (fingerprint, title, evidence) => ({ fingerprint, title, evidence, relatedIssueNumbers: [] })
const create = { id: 'combined-issue', kind: 'issue-create', roundId: 'round-open', actor: 'leader' }
test('all GitHub create bodies travel intact over stdin, never argv, beyond the Windows command-line limit', () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'loop-body-transport-'))
  const realSpawnSync = childProcess.spawnSync
  try {
    execFileSync('git', ['init', '--quiet', cwd])
    execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', `https://github.com/${REPO}.git`])
    const reg = { ...config, source: cwd, registered: [{ repoId: REPO_ID, projectId: PROJECT, hostId: 'local', path: cwd }] }
    const body = '完整正文🙂\n'.repeat(6000), marker = '<!-- fixture-body-marker -->'
    assert.ok(body.length > 32767)
    const calls = []
    childProcess.spawnSync = (command, args, options) => {
      if (command !== 'gh') return realSpawnSync(command, args, options)
      calls.push(args)
      assert.deepEqual(args.slice(-2), ['--body-file', '-'])
      assert.equal(args.includes('--body'), false)
      assert.ok(args.join(' ').length < 1000)
      assert.equal(args.some(a => a.includes(marker) || a.includes('完整正文')), false)
      assert.equal(options.shell, false)
      // A real child stands in for gh and reads its pipe, not a mock of the returned body.
      return realSpawnSync(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], options)
    }
    syncBuiltinESMExports()
    let gated = 0
    for (const kind of ['issue-create', 'feature-pr', 'promote-test-pr', 'promote-prod-pr', 'promote-main-pr']) {
      const op = { kind, title: 'Synthetic create', branch: 'agent/body-fixture', headRef: 'dev', baseRef: 'test', body, marker }
      const received = writeGitHub({ cwd, registration: reg, values: { GH_TOKEN: 'fixture-gh-token' }, state: {}, op, operationGate: () => { gated++ } })
      assert.equal(received, `${body}\n\n${marker}`)
    }
    assert.equal(calls.length, 5)
    assert.equal(gated, 5)
  } finally {
    childProcess.spawnSync = realSpawnSync
    syncBuiltinESMExports()
    rmSync(cwd, { recursive: true, force: true })
  }
})
// Actions checkout can be detached and shallow. Native feature fixtures own their
// two-commit repository instead of depending on the caller's branch/history.
const dispatchGitRoot = mkdtempSync(path.join(os.tmpdir(), 'loop-dispatch-git-'))
{
  const git = args => execFileSync('git', args, { cwd: dispatchGitRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(['init', '-b', 'agent/input']); git(['remote', 'add', 'origin', `https://github.com/${REPO}.git`])
  fs.writeFileSync(path.join(dispatchGitRoot, 'fixture.txt'), 'input')
  git(['add', '.']); git(['-c', 'user.name=Qian Xi', '-c', 'user.email=1964055097@qq.com', 'commit', '-m', 'fixture input'])
  git(['switch', '-c', 'agent/delivery'])
  fs.writeFileSync(path.join(dispatchGitRoot, 'fixture.txt'), 'delivered')
  git(['add', '.']); git(['-c', 'user.name=Qian Xi', '-c', 'user.email=1964055097@qq.com', 'commit', '-m', 'fixture delivery'])
}
after(() => { assert.equal(path.dirname(dispatchGitRoot), os.tmpdir()); rmSync(dispatchGitRoot, { recursive: true, force: true }) })
function dispatchFixture() {
  const cwd = dispatchGitRoot
  const git = ref => execFileSync('git', ['rev-parse', ref], { cwd, encoding: 'utf8' }).trim()
  const feature = { branch: execFileSync('git', ['branch', '--show-current'], { cwd, encoding: 'utf8' }).trim(), sha: git('HEAD'), tree: git('HEAD^{tree}') }
  const testedSha = git('HEAD^'), testedTree = git('HEAD^^{tree}'), nativeRunId = 'run_66c993a7129e'
  const leader = 'receipt-leader', role = 'close-dev', bot = ROLE_BOTS[role]
  const launchText = `orca-loop/launch/v1:${AUTOMATIONS.Close}:Close`
  const chats = [{ id: leader, home: false, closed: false, lastSaid: '' }], mail = {}
  const calls = []
  const leaderAutomation = { id: AUTOMATIONS.Close, prompt: launchText, bot: { botId: ROLE_BOTS.leader.id, runsIn: 'new' }, reuseSession: false, executionTargetType: 'local', executionTargetId: 'local' }
  const automationRun = { id: 'automation-execution-fixture', automationId: AUTOMATIONS.Close, chatSessionId: leader, sessionKind: 'chat', status: 'completed', trigger: 'manual', createdAt: 1, startedAt: 2, dispatchedAt: 3, launchedAt: 4, outputSnapshot: { truncated: false }, error: null }
  const result = {
    dispatch: { id: 'ctx-fixture-child', runId: nativeRunId, taskId: 'task-fixture-child', task_id: 'task-fixture-child', contractVersion: 1, assigneeHandle: 'structworker-fixture-child', assigneePaneKey: 'structured-agent-session-child:pane', processIncarnation: 'structured:child', capabilityRevokedAt: null, retryOfDispatchId: null, status: 'dispatched', failureCount: 0, terminationReason: null, hostScope: { kind: 'local', hostId: 'local' } },
    worker: { dispatchId: 'ctx-fixture-child', state: 'ready', stage: 'input_accepted', agentTerminalHandle: 'structworker-fixture-child', worktreeId: `${REPO_ID}::${cwd.replace(/\\/g, '/').replace(/\/$/, '')}`, lastError: null }, handedOnTo: null,
  }
  let messages = []
  // The fixture checkout stands in for the registered source so the test does not depend on the owner host's source path.
  const ctx = { cwd, reg: { ...config, source: cwd, registered: [{ repoId: REPO_ID, projectId: PROJECT, hostId: 'local', path: cwd }] },
    botList: () => Object.values(ROLE_BOTS), botChats: () => chats, mailbox: id => structuredClone(mail[id] || []),
    chatHistory: () => ({ orcaSessionId: leader, kind: 'chat', limited: false, state: 'working', entries: [{ kind: 'message', role: 'user', text: launchText }] }),
    automation: () => leaderAutomation, automationRuns: queried => queried === AUTOMATIONS.Close ? [automationRun] : [],
    gh(endpoint) { assert.equal(endpoint, `git/ref/heads/${feature.branch}`); return { ref: `refs/heads/${feature.branch}`, object: { type: 'commit', sha: feature.sha } } },
    orca(args) { calls.push(args); if (args[0] === 'worker-show') return structuredClone(result); assert.equal(args[0], 'inbox'); assert.equal(args[2], result.dispatch.runId); return { messages: structuredClone(messages) } },
  }
  let state = initial(config)
  const launch = native.leaderLaunch(ctx, state, { type: 'Close', automationId: AUTOMATIONS.Close, leaderSessionId: leader })
  state = transition(state, 'trigger', { ...launch, snapshot: { sha: testedSha, tree: testedTree, inventory: { issues: [], prs: [] } } })
  const claimInput = { ...claim, roundId: launch.roundId }
  state = transition(state, 'claim', { ...claimInput, nativeIssue: reconcileObservation(nativeFixture(), claimInput, state) })
  const question = { id: 'question-native-child', kind: 'role-question', role, roundId: launch.roundId, issue, attempt: 1, actor: 'leader', fromSessionId: leader }
  state = transition(state, 'intent', question)
  chats.push({ id: 'role-child-chat', home: false, closed: false })
  mail['role-child-chat'] = [questionMail(state.intents[question.id], 'role-child-chat')]
  state = transition(state, 'reconcile', { id: question.id, observation: reconcileObservation(ctx, state.intents[question.id], state) })
  const assignment = { runId: launch.runId, nativeRunId, roundId: launch.roundId, issue, role, attempt: 1, taskId: result.dispatch.taskId, dispatchId: result.dispatch.id, workerId: result.dispatch.assigneeHandle, questionTaskId: question.id, chatId: 'role-child-chat', botId: bot.id, testedSha, testedTree }
  function complete(report, outcome = 'succeeded', messageId = 'msg-native-child') {
    Object.assign(result.dispatch, { status: 'completed', capabilityRevokedAt: '2026-12-01T01:40:59.677Z', completedAt: '2026-12-01T01:40:59.677Z' })
    Object.assign(result.worker, { state: 'succeeded', stage: 'settled' })
    messages = [{ id: messageId, type: 'worker_done', run_id: result.dispatch.runId, from_handle: report.workerId, sender_pane_key: result.dispatch.assigneePaneKey, pointer_process_incarnation: null, body: JSON.stringify(report), payload: JSON.stringify({ taskId: report.taskId, dispatchId: report.dispatchId, outcome, protocolVersion: 1, verdict: report.verdict, reportDigest: digest(report) }) }]
    return messages[0]
  }
  const reportFor = value => ({ ...value, ...(value.role === 'close-dev' ? { feature } : {}), protocolVersion: 1, verdict: 'PASS', checks: [{ name: 'fixture native child', status: 'success', evidence: 'fixture:unit' }], evidence: ['fixture:unit'], notRun: [], nextAction: 'independent QA' })
  return { ctx, state, assignment, result, calls, complete, reportFor, chats, mail, feature }
}
test('settled native receipt accepts normal completed capability revocation without authorizing an active assignment', () => {
  const f = dispatchFixture(), assignment = { ...f.assignment, runId: f.assignment.nativeRunId }
  f.state.rounds[assignment.roundId].runId = assignment.runId
  f.state.issues[issue].assignments['close-dev:1'] = { ...assignment, status: 'RUNNING', nativeBinding: native.assignmentObservation(f.ctx, assignment, config).binding }
  const report = f.reportFor(assignment)
  f.complete(report)
  const receipt = native.reportReceipt(f.ctx, report, 'msg-native-child', f.state)
  assert.equal(receipt.nativeRunId, assignment.nativeRunId)
  assert.throws(() => native.assignmentObservation(f.ctx, assignment, config), /dispatch|revoked|active/i)
})
test('production Close trigger/question/native assignment/completed receipt/report keeps logical and native Runs distinct', () => {
  const f = dispatchFixture()
  assert.notEqual(f.assignment.runId, f.assignment.nativeRunId)
  const observed = native.assignmentObservation(f.ctx, f.assignment, config)
  const assignment = { ...f.assignment, nativeRunId: observed.dispatch.runId, nativeBinding: observed.binding }
  const assigned = transition(f.state, 'assign', assignment), report = f.reportFor(f.assignment)
  f.complete(report)
  const receipt = native.reportReceipt(f.ctx, report, 'msg-native-child', assigned)
  const settled = transition(assigned, 'report', { report, receipt })
  assert.equal(settled.issues[issue].stage, 'FEATURE_QA')
  assert.equal(settled.issues[issue].assignments['close-dev:1'].nativeRunId, f.assignment.nativeRunId)
  assert.equal(receipt.runId, f.assignment.runId)
  assert.equal(receipt.nativeRunId, f.assignment.nativeRunId)
  assert.equal(f.calls.find(c => c[0] === 'inbox')[2], f.assignment.nativeRunId)
  assert.deepEqual(transition(settled, 'report', { report, receipt }), settled)
})
function assignedDispatchFixture() {
  const f = dispatchFixture(), observed = native.assignmentObservation(f.ctx, f.assignment, config)
  f.state = transition(f.state, 'assign', { ...f.assignment, nativeRunId: observed.dispatch.runId, nativeBinding: observed.binding })
  f.report = f.reportFor(f.assignment)
  f.message = f.complete(f.report)
  return f
}
test('public report CLI accepts immutable legacy native feature fields with CAS and exact replay', async () => {
  const f = assignedDispatchFixture(), temp = mkdtempSync(path.join(os.tmpdir(), 'loop-legacy-report-cli-'))
  const { feature, ...raw } = f.report
  const report = { ...raw, featureBranch: feature.branch, featureSha: feature.sha, featureTree: feature.tree, evidence: ['fixture:完整原文🙂'] }
  const message = f.complete(report), original = structuredClone(report), originalBody = message.body, originalDigest = digest(report)
  const realSpawnSync = childProcess.spawnSync, realRead = fs.readFileSync, realpath = fs.realpathSync.native
  fs.writeFileSync(path.join(temp, 'state.json'), JSON.stringify(f.state))
  const input = writeInput(temp, { report, messageId: message.id, receipt: { caller: 'cannot authorize feature delivery' } })
  // Only external/native responses and the fixed source path are redirected; worker Git and the CAS store are real.
  fs.readFileSync = (file, ...args) => file === LIBRARY ? JSON.stringify({ env: [{ name: 'GH_TOKEN', value: 'fixture-feature-token' }] }) : realRead(file, ...args)
  fs.realpathSync.native = file => realpath(file === config.source ? f.ctx.cwd : file)
  childProcess.spawnSync = (command, args, options) => {
    if (command === 'gh') {
      assert.deepEqual(args, ['api', 'repos/' + REPO + '/git/ref/heads/' + feature.branch])
      return { status: 0, stdout: JSON.stringify(f.ctx.gh('git/ref/heads/' + feature.branch)) }
    }
    if (command !== ORCA) return realSpawnSync(command, args, { ...options, cwd: options.cwd === config.source ? f.ctx.cwd : options.cwd })
    let result
    if (args[0] === 'worktree') { assert.deepEqual(args, ['worktree', 'list', '--repo', 'id:' + REPO_ID, '--json']); result = { worktrees: f.ctx.reg.registered } }
    else if (args[0] === 'bot' && args[1] === 'list') result = { bots: Object.values(ROLE_BOTS) }
    else if (args[0] === 'bot' && args[1] === 'chats') result = { chats: f.chats }
    else if (args[1] === 'worker-show') { assert.deepEqual(args, ['orchestration', 'worker-show', '--dispatch', f.assignment.dispatchId, '--json', '--full']); result = f.result }
    else if (args.includes('--run')) { assert.deepEqual(args, ['orchestration', 'inbox', '--run', f.assignment.nativeRunId, '--limit', '1000', '--json', '--full']); result = { count: 1, messages: [message] } }
    else { assert.deepEqual(args, ['orchestration', 'inbox', '--terminal', handleOf(f.assignment.chatId), '--limit', '100', '--json', '--full']); result = { messages: f.mail[f.assignment.chatId] } }
    return { status: 0, stdout: JSON.stringify({ ok: true, result }) }
  }
  syncBuiltinESMExports()
  try {
    const argv = ['report', '--dir', temp, '--input', input, '--expect', String(f.state.revision)]
    const settled = await main(argv), stored = read(temp), record = stored.reports[message.id]
    assert.equal(stored.revision, f.state.revision + 1)
    assert.equal(stored.issues[issue].stage, 'FEATURE_QA')
    assert.equal(stored.issues[issue].assignments['close-dev:1'].status, 'SETTLED')
    assert.deepEqual(stored.issues[issue].feature, feature)
    assert.equal(stored.issues[issue].qa, null)
    assert.deepEqual(record.report, original)
    assert.equal(Object.hasOwn(record.report, 'feature'), false)
    assert.equal(digest(record.report), originalDigest)
    assert.equal(record.receipt.feature.reportDigest, originalDigest)
    assert.equal(record.receipt.caller, undefined)
    assert.equal(message.body, originalBody)
    await assert.rejects(() => main(argv), /CAS_CONFLICT/)
    argv[argv.length - 1] = String(settled.revision)
    assert.deepEqual(await main(argv), settled)
    assert.deepEqual(read(temp), stored)
  } finally {
    fs.readFileSync = realRead; fs.realpathSync.native = realpath; childProcess.spawnSync = realSpawnSync; syncBuiltinESMExports()
    assert.equal(path.dirname(temp), os.tmpdir()); rmSync(temp, { recursive: true, force: true })
  }
})

test('matching nested and legacy delivery fields preserve the raw native report', () => {
  const f = assignedDispatchFixture(), report = { ...f.report, featureBranch: f.feature.branch, featureSha: f.feature.sha, featureTree: f.feature.tree }
  const message = f.complete(report), original = structuredClone(report), receipt = native.reportReceipt(f.ctx, Object.freeze(report), message.id, f.state)
  const settled = transition(f.state, 'report', { report, receipt })
  assert.deepEqual(settled.issues[issue].feature, f.feature)
  assert.deepEqual(settled.reports[message.id].report, original)
  assert.equal(receipt.feature.reportDigest, JSON.parse(message.payload).reportDigest)
})
test('legacy delivery rejects partial, conflicting, malformed and wrongly typed feature identities', () => {
  const f = assignedDispatchFixture(), { feature, ...raw } = f.report
  const fields = { featureBranch: feature.branch, featureSha: feature.sha, featureTree: feature.tree }
  const rejected = report => {
    const message = f.complete(report)
    assert.throws(() => native.reportReceipt(f.ctx, report, message.id, f.state), /legacy|feature|branch|SHA|tree|HEAD|Git/i)
  }
  for (const key of Object.keys(fields)) {
    const incomplete = { ...fields }; delete incomplete[key]
    rejected({ ...raw, ...incomplete })
    rejected({ ...raw, feature, ...incomplete })
    for (const value of [null, 42, true, [fields[key]], { value: fields[key] }]) rejected({ ...raw, ...fields, [key]: value })
  }
  for (const changed of [{ featureBranch: 'agent/conflicting' }, { featureSha: f.assignment.testedSha }, { featureTree: '0'.repeat(40) }]) rejected({ ...raw, feature, ...fields, ...changed })
  for (const featureBranch of ['', 'dev', 'test', 'prod', 'main', '../other', 'agent//other', 'agent/other-worker']) rejected({ ...raw, ...fields, featureBranch })
  for (const key of ['featureSha', 'featureTree']) for (const value of ['', 'a'.repeat(39), 'A'.repeat(40), '0'.repeat(40)]) rejected({ ...raw, ...fields, [key]: value })
  for (const feature of [null, [], 'feature', { ...f.feature, sha: [f.feature.sha] }, { ...f.feature, tree: [f.feature.tree] }]) rejected({ ...raw, feature, ...fields })
})
test('legacy delivery remains bound to original native body, payload, exact remote head and verified receipt', () => {
  const f = assignedDispatchFixture(), { feature, ...raw } = f.report
  const report = { ...raw, featureBranch: feature.branch, featureSha: feature.sha, featureTree: feature.tree }
  let message = f.complete(report)
  message.body = JSON.stringify({ ...report, feature })
  assert.throws(() => native.reportReceipt(f.ctx, report, message.id, f.state), /native worker_done body/)
  message = f.complete(report)
  message.payload = JSON.stringify({ ...JSON.parse(message.payload), reportDigest: '0'.repeat(64) })
  assert.throws(() => native.reportReceipt(f.ctx, report, message.id, f.state), /digest/)
  message = f.complete(report)
  const gh = f.ctx.gh
  f.ctx.gh = () => ({ ref: 'refs/heads/' + feature.branch, object: { type: 'commit', sha: f.assignment.testedSha } })
  assert.throws(() => native.reportReceipt(f.ctx, report, message.id, f.state), /remote branch head/)
  f.ctx.gh = gh
  const receipt = native.reportReceipt(f.ctx, report, message.id, f.state)
  for (const changed of [undefined, { ...receipt.feature, reportDigest: '0'.repeat(64) }, { ...receipt.feature, bindingDigest: '0'.repeat(64) }, { ...receipt.feature, sha: f.assignment.testedSha }]) {
    assert.throws(() => transition(f.state, 'report', { report, receipt: { ...receipt, feature: changed } }), /feature observation/i)
  }
})

test('Close Dev records the delivered feature, retaining the immutable assignment input for provenance', () => {
  const f = assignedDispatchFixture()
  f.state.issues[issue].qa = { verdict: 'PASS', testedSha: f.assignment.testedSha, testedTree: f.assignment.testedTree }
  const receipt = native.reportReceipt(f.ctx, f.report, f.message.id, f.state)
  const state = transition(f.state, 'report', { report: f.report, receipt })
  assert.deepEqual(state.issues[issue].feature, f.feature)
  assert.equal(state.issues[issue].assignments['close-dev:1'].testedSha, f.assignment.testedSha)
  assert.notEqual(state.issues[issue].feature.sha, f.assignment.testedSha)
  assert.equal(state.issues[issue].qa, null)
})
test('Close Dev PASS rejects missing/conflicting delivery, changed remote head, body or unverified caller data', () => {
  const f = assignedDispatchFixture(), original = structuredClone(f.report)
  for (const feature of [undefined, { ...f.feature, sha: f.assignment.testedSha }, { ...f.feature, tree: '0'.repeat(40) }, { ...f.feature, branch: 'agent/another-worker' }, { ...f.feature, branch: 'dev' }, { ...f.feature, branch: '../other' }]) {
    const report = { ...original, feature }
    const message = f.complete(report)
    assert.throws(() => native.reportReceipt(f.ctx, report, message.id, f.state), /feature|branch|HEAD|Git/i)
  }
  f.complete(original)
  const gh = f.ctx.gh
  for (const remote of [{ ref: `refs/heads/${f.feature.branch}`, object: { type: 'commit', sha: f.assignment.testedSha } }, { ref: 'refs/heads/another', object: { type: 'commit', sha: f.feature.sha } }, { ref: `refs/heads/${f.feature.branch}`, object: { type: 'tag', sha: f.feature.sha } }]) {
    f.ctx.gh = () => remote
    assert.throws(() => native.reportReceipt(f.ctx, original, 'msg-native-child', f.state), /remote branch head/)
  }
  f.ctx.gh = gh
  f.message = f.complete(original)
  f.message.body = JSON.stringify({ ...original, feature: { ...f.feature, sha: f.assignment.testedSha } })
  assert.throws(() => native.reportReceipt(f.ctx, original, f.message.id, f.state), /native worker_done body/)
  f.complete(original)
  const receipt = native.reportReceipt(f.ctx, original, 'msg-native-child', f.state)
  for (const changed of [{ feature: undefined }, { feature: { ...receipt.feature, reportDigest: '0'.repeat(64) } }, { feature: { ...receipt.feature, bindingDigest: '0'.repeat(64) } }, { feature: { ...receipt.feature, sha: f.assignment.testedSha } }]) {
    assert.throws(() => transition(f.state, 'report', { report: original, receipt: { ...receipt, ...changed } }), /feature observation/i)
  }
})
for (const legacy of [false, true]) test('feature proof reads the registered worker Git root and rejects an unrelated input: ' + (legacy ? 'legacy' : 'nested'), () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'loop-feature-proof-')), source = path.join(temp, 'source'), worker = path.join(temp, 'worker')
  fs.mkdirSync(source)
  const git = args => execFileSync('git', args, { cwd: source, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  try {
    git(['init', '-b', 'agent/input']); git(['remote', 'add', 'origin', `https://github.com/${REPO}.git`])
    fs.writeFileSync(path.join(source, 'fixture.txt'), 'input')
    git(['add', '.']); git(['-c', 'user.name=Qian Xi', '-c', 'user.email=1964055097@qq.com', 'commit', '-m', 'fixture input'])
    const base = { sha: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']) }
    git(['switch', '-c', 'agent/delivery'])
    fs.writeFileSync(path.join(source, 'fixture.txt'), 'delivered')
    git(['add', '.']); git(['-c', 'user.name=Qian Xi', '-c', 'user.email=1964055097@qq.com', 'commit', '-m', 'fixture delivery'])
    const feature = { branch: 'agent/delivery', sha: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']) }
    git(['switch', 'agent/input']); git(['worktree', 'add', worker, 'agent/delivery'])
    const f = dispatchFixture()
    f.ctx.cwd = source
    f.ctx.reg = { ...config, source, registered: [source, worker].map(root => ({ repoId: REPO_ID, projectId: PROJECT, hostId: 'local', path: root })) }
    f.ctx.gh = endpoint => { assert.equal(endpoint, 'git/ref/heads/agent/delivery'); return { ref: 'refs/heads/agent/delivery', object: { type: 'commit', sha: feature.sha } } }
    f.result.worker.worktreeId = `${REPO_ID}::${worker}`
    Object.assign(f.assignment, { testedSha: base.sha, testedTree: base.tree })
    f.state = transition(f.state, 'assign', { ...f.assignment, nativeBinding: native.assignmentObservation(f.ctx, f.assignment, config).binding })
    let report = { ...f.reportFor(f.assignment), feature }
    if (legacy) { report = { ...report, featureBranch: feature.branch, featureSha: feature.sha, featureTree: feature.tree }; delete report.feature }
    f.complete(report)
    assert.deepEqual(transition(f.state, 'report', { report, receipt: native.reportReceipt(f.ctx, report, 'msg-native-child', f.state) }).issues[issue].feature, feature)
    // A real unrelated commit, available in the shared object database, cannot act as the worker's input ancestor.
    git(['switch', '--orphan', 'agent/unrelated'])
    fs.writeFileSync(path.join(source, 'unrelated.txt'), 'unrelated')
    git(['add', '.']); git(['-c', 'user.name=Qian Xi', '-c', 'user.email=1964055097@qq.com', 'commit', '-m', 'fixture unrelated'])
    const unrelated = { sha: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']) }
    const a = f.state.issues[issue].assignments['close-dev:1']
    Object.assign(a, { testedSha: unrelated.sha, testedTree: unrelated.tree })
    Object.assign(a.nativeBinding, { testedSha: unrelated.sha, testedTree: unrelated.tree })
    report = { ...report, testedSha: unrelated.sha, testedTree: unrelated.tree }
    f.complete(report)
    assert.throws(() => native.reportReceipt(f.ctx, report, 'msg-native-child', f.state), /ancestry/)
  } finally { assert.equal(path.dirname(temp), os.tmpdir()); rmSync(temp, { recursive: true, force: true }) }
})
test('feature remote observation uses only a pinned repository read through the controlled argv boundary', () => {
  const f = dispatchFixture(), realSpawnSync = childProcess.spawnSync
  childProcess.spawnSync = (command, args, options) => {
    if (command !== 'gh') return realSpawnSync(command, args, options)
    assert.deepEqual(args, ['api', `repos/${REPO}/git/ref/heads/agent/fixture`])
    return { status: 0, stdout: JSON.stringify({ ref: 'refs/heads/agent/fixture', object: { type: 'commit', sha: f.feature.sha } }) }
  }
  syncBuiltinESMExports()
  try {
    const ctx = native.nativeContext(config, f.ctx.reg, { GH_TOKEN: 'synthetic-feature-token' }, f.ctx.cwd)
    assert.equal(ctx.gh('git/ref/heads/agent/fixture').object.sha, f.feature.sha)
    for (const endpoint of ['git/ref/heads/../other', 'git/ref/heads/agent//other', 'git/ref/heads/agent/fixture?other=1', 'git/ref/heads/-delete']) assert.throws(() => ctx.gh(endpoint), /controlled allowed/)
  } finally { childProcess.spawnSync = realSpawnSync; syncBuiltinESMExports() }
})
test('settled receipt and state reject changed native/logical report identities even with a rehashed payload', () => {
  const f = assignedDispatchFixture()
  for (const changed of [{ nativeRunId: 'run_wrong' }, { runId: 'run-wrong' }, { roundId: 'round-wrong' }, { taskId: 'task-wrong' }, { dispatchId: 'ctx-wrong' }, { workerId: 'worker-wrong' }, { chatId: 'chat-wrong' }, { botId: 'bot-wrong' }, { questionTaskId: 'question-wrong' }, { attempt: 2 }, { testedSha: 'c'.repeat(40) }, { testedTree: 'd'.repeat(40) }]) {
    const report = { ...f.report, ...changed }
    f.message.body = JSON.stringify(report)
    f.message.payload = JSON.stringify({ taskId: report.taskId, dispatchId: report.dispatchId, outcome: 'succeeded', protocolVersion: 1, verdict: report.verdict, reportDigest: digest(report) })
    assert.throws(() => native.reportReceipt(f.ctx, report, f.message.id, f.state), /identity|mismatch|assignment|Run|task/i, JSON.stringify(changed))
  }
  assert.throws(() => native.reportReceipt(f.ctx, f.report, 'msg-wrong', f.state), /missing/i)
  const binding = f.state.issues[issue].assignments['close-dev:1'].nativeBinding
  binding.nativeRunId = 'run_wrong'
  assert.throws(() => native.reportReceipt(f.ctx, f.report, f.message.id, f.state), /binding|Run|mismatch/i)
})
test('exact worker_done requires successful payload, native sender, Run, pane/incarnation and digest', () => {
  const f = assignedDispatchFixture(), original = structuredClone(f.message)
  for (const changed of [{ run_id: 'run_wrong' }, { from_handle: 'worker-wrong' }, { sender_pane_key: 'wrong', pointer_process_incarnation: 'wrong' }, { type: 'status' }]) {
    Object.assign(f.message, original, changed)
    assert.throws(() => native.reportReceipt(f.ctx, f.report, original.id, f.state), /worker_done|missing|pane|incarnation/i)
  }
  for (const changed of [{ taskId: 'task-wrong' }, { dispatchId: 'ctx-wrong' }, { outcome: 'failed' }, { protocolVersion: 2 }, { verdict: 'FAIL' }, { reportDigest: '0'.repeat(64) }]) {
    Object.assign(f.message, original)
    f.message.payload = { ...JSON.parse(original.payload), ...changed }
    assert.throws(() => native.reportReceipt(f.ctx, f.report, original.id, f.state), /task|dispatch|digest|structured/i)
  }
  Object.assign(f.message, original, { sender_pane_key: null, pointer_process_incarnation: f.result.dispatch.processIncarnation })
  assert.equal(native.reportReceipt(f.ctx, f.report, original.id, f.state).outcome, 'succeeded')
  const failed = { ...f.report, verdict: 'FAIL', checks: [{ name: 'unit', status: 'failure', evidence: 'fixture:actual failure' }], nextAction: 'fix then retry' }
  f.complete(failed)
  const receipt = native.reportReceipt(f.ctx, failed, original.id, f.state)
  assert.equal(transition(f.state, 'report', { report: failed, receipt }).issues[issue].stage, 'DEVELOPING')
})
test('native assignment/receipt never accept revoked active, stopped, replaced, foreign or retried identities', () => {
  const f = assignedDispatchFixture(), original = structuredClone(f.result)
  for (const changed of [{ status: 'dispatched' }, { status: 'stopped' }, { status: 'failed' }, { taskId: 'task-other' }, { id: 'ctx-other' }, { runId: 'run_other' }, { assigneeHandle: 'worker-other' }, { retryOfDispatchId: 'ctx-other' }, { terminationReason: 'cancelled' }]) {
    Object.assign(f.result.dispatch, original.dispatch, changed)
    assert.throws(() => native.reportReceipt(f.ctx, f.report, f.message.id, f.state), /dispatch|identity|completed|binding|worker/i)
  }
  Object.assign(f.result.dispatch, original.dispatch)
  for (const changed of [{ state: 'failed' }, { worktreeId: 'foreign::C:/fixture' }, { dispatchId: 'ctx-other' }, { agentTerminalHandle: 'worker-other' }]) {
    Object.assign(f.result.worker, original.worker, changed)
    assert.throws(() => native.reportReceipt(f.ctx, f.report, f.message.id, f.state), /worker|project|completed|identity/i)
  }
  Object.assign(f.result.worker, original.worker)
  f.result.handedOnTo = 'ctx-replacement'
  assert.throws(() => native.reportReceipt(f.ctx, f.report, f.message.id, f.state), /replaced/i)
  f.result.handedOnTo = null
  f.result.dispatch.status = 'dispatched'
  assert.throws(() => native.assignmentObservation(f.ctx, f.assignment, config), /revoked|active/i)
  f.result.dispatch.capabilityRevokedAt = null
  Object.assign(f.result.worker, { state: 'working', stage: 'working' })
  assert.throws(() => native.assignmentObservation(f.ctx, { ...f.assignment, nativeRunId: 'run_other' }, config), /identity/i)
  assert.doesNotThrow(() => native.assignmentObservation(f.ctx, f.assignment, config))
})
test('successive Close workers bind different native Runs while retaining the same logical owner', () => {
  const f = assignedDispatchFixture()
  const firstReceipt = native.reportReceipt(f.ctx, f.report, f.message.id, f.state)
  let state = transition(f.state, 'report', { report: f.report, receipt: firstReceipt })
  const question = { id: 'question-native-qa', kind: 'role-question', role: 'close-qa', attempt: 1, roundId: f.assignment.roundId, issue, actor: 'leader', fromSessionId: 'receipt-leader' }
  state = transition(state, 'intent', question)
  f.chats.push({ id: 'qa-chat', home: false, closed: false })
  f.mail['qa-chat'] = [questionMail(state.intents[question.id], 'qa-chat')]
  state = transition(state, 'reconcile', { id: question.id, observation: reconcileObservation(f.ctx, state.intents[question.id], state) })
  Object.assign(f.result.dispatch, { id: 'ctx-qa-child', taskId: 'task-qa-child', task_id: 'task-qa-child', runId: 'run_native_qa_separate', assigneeHandle: 'structworker-qa', assigneePaneKey: 'qa:pane', processIncarnation: 'structured:qa', status: 'dispatched', capabilityRevokedAt: null })
  Object.assign(f.result.worker, { dispatchId: 'ctx-qa-child', agentTerminalHandle: 'structworker-qa', state: 'ready', stage: 'input_accepted' })
  const qa = { ...f.assignment, nativeRunId: f.result.dispatch.runId, role: 'close-qa', workerId: 'structworker-qa', taskId: 'task-qa-child', dispatchId: 'ctx-qa-child', botId: ROLE_BOTS['close-qa'].id, chatId: 'qa-chat', questionTaskId: question.id, testedSha: f.feature.sha, testedTree: f.feature.tree }
  assert.throws(() => transition(state, 'assign', { ...qa, testedSha: f.assignment.testedSha, testedTree: f.assignment.testedTree }), /QA target mismatch/)
  botTaskAssignment(f.ctx, state, qa)
  const observed = native.assignmentObservation(f.ctx, qa, config)
  state = transition(state, 'assign', { ...qa, nativeBinding: observed.binding })
  const report = f.reportFor(qa), message = f.complete(report, 'succeeded', 'msg-native-qa')
  const receipt = native.reportReceipt(f.ctx, report, message.id, state)
  const late = structuredClone(state); late.issues[issue].attempts['close-qa'] = 2
  assert.throws(() => transition(late, 'report', { report, receipt }), /Late|obsolete/)
  state = transition(state, 'report', { report, receipt })
  assert.equal(state.issues[issue].stage, 'FEATURE_QA_PASS')
  assert.notEqual(state.issues[issue].assignments['close-dev:1'].nativeRunId, state.issues[issue].assignments['close-qa:1'].nativeRunId)
})
function stoppedFixture({ omitPane = false } = {}) {
  const f = dispatchFixture()
  if (omitPane) delete f.result.dispatch.assigneePaneKey
  const observed = native.assignmentObservation(f.ctx, f.assignment, config)
  f.state = transition(f.state, 'assign', { ...f.assignment, nativeBinding: observed.binding })
  Object.assign(f.result.dispatch, { status: 'failed', capabilityRevokedAt: '2026-12-01T14:40:26.123Z', terminationReason: 'operator_close' })
  Object.assign(f.result.worker, { state: 'failed', stage: 'process_exited', lastError: 'The worker chat was closed' })
  f.chats.find(c => c.id === f.assignment.chatId).closed = true
  f.result.projection = { id: f.assignment.dispatchId, dispatchId: f.assignment.dispatchId, taskId: f.assignment.taskId, runId: f.assignment.nativeRunId, host: { kind: 'local', id: 'local' }, workspace: { id: f.result.worker.worktreeId }, stage: { worker: 'failed', dispatch: 'failed', detail: 'process_exited' }, outcome: 'failed', liveness: { verdict: 'exited', source: 'execution_host' }, resource: { ownerDispatchId: f.assignment.dispatchId } }
  f.result.observation = { status: 'exited', exactWorker: true, addressable: true }
  f.result.terminalResource = { originDispatchId: f.assignment.dispatchId, ownerDispatchId: f.assignment.dispatchId, worktreeId: f.result.worker.worktreeId, terminalHandle: f.assignment.workerId, endpointIncarnation: f.result.dispatch.processIncarnation }
  f.request = { roundId: f.assignment.roundId, issue, role: f.assignment.role, attempt: 1, dispatchId: f.assignment.dispatchId }
  return f
}
test('recover-assignment preserves an interrupted attempt and allows only the next exact fresh role question', () => {
  const f = stoppedFixture(), before = structuredClone(f.state.issues[issue])
  const observation = { binding: before.assignments['close-dev:1'].nativeBinding, ...f.result }
  let state
  assert.doesNotThrow(() => { state = transition(f.state, 'recover-assignment', { ...f.request, observation }) })
  const work = state.issues[issue]
  assert.equal(work.assignments['close-dev:1'].status, 'INTERRUPTED')
  assert.deepEqual(work.assignments['close-dev:1'].interruption, observation)
  assert.equal(work.ownerRunId, before.ownerRunId)
  assert.equal(work.stage, before.stage)
  assert.equal(work.qa, null)
  assert.deepEqual(state.reports, {})
  assert.deepEqual(transition(state, 'recover-assignment', { ...f.request, observation }), state)
  const question = { id: 'recovery-next', kind: 'role-question', roundId: f.assignment.roundId, issue, role: 'close-dev', attempt: 2, actor: 'leader', fromSessionId: 'receipt-leader' }
  assert.doesNotThrow(() => transition(state, 'intent', question))
  assert.throws(() => transition(state, 'intent', { ...question, attempt: 3 }), /attempt/i)
  const report = f.reportFor(f.assignment)
  const receipt = { type: 'worker_done', runId: report.runId, nativeRunId: report.nativeRunId, taskId: report.taskId, dispatchId: report.dispatchId, from: report.workerId, outcome: 'succeeded', messageId: 'msg-late' }
  assert.throws(() => transition(state, 'report', { report: { ...report, verdict: 'FAIL' }, receipt }), /Late|obsolete|interrupted/i)
})
test('native recovery accepts an incarnation-only dispatch whose optional pane was omitted at assignment', () => {
  const f = stoppedFixture({ omitPane: true }), old = f.state.issues[issue].assignments['close-dev:1']
  assert.equal(old.nativeBinding.assigneePaneKey, null)
  const observation = native.interruptedAssignmentObservation(f.ctx, f.state, f.request)
  const recovered = transition(f.state, 'recover-assignment', { ...f.request, observation })
  assert.equal(recovered.issues[issue].assignments['close-dev:1'].status, 'INTERRUPTED')
  assert.equal(recovered.issues[issue].qa, null)
  f.result.dispatch.processIncarnation = 'different-incarnation'
  assert.throws(() => native.interruptedAssignmentObservation(f.ctx, f.state, f.request), /pane\/incarnation|binding/)
})
test('native stopped recovery requires exact full exit projection, revoked terminal state and resource ownership', () => {
  const f = stoppedFixture(), original = structuredClone(f.result)
  const observe = () => native.interruptedAssignmentObservation(f.ctx, f.state, f.request)
  assert.doesNotThrow(observe)
  const changes = [
    { dispatch: { status: 'dispatched' } }, { dispatch: { status: 'completed' }, worker: { state: 'succeeded' } },
    { dispatch: { capabilityRevokedAt: null } }, { dispatch: { terminationReason: null } },
    { dispatch: { id: 'ctx-other' } }, { dispatch: { taskId: 'task-other' } }, { dispatch: { runId: 'run-other' } },
    { dispatch: { assigneeHandle: 'worker-other' } }, { dispatch: { assigneePaneKey: 'pane-other' } }, { dispatch: { processIncarnation: 'process-other' } },
    { dispatch: { retryOfDispatchId: 'ctx-other' } }, { handedOnTo: 'ctx-new' },
    { worker: { worktreeId: `${REPO_ID}::${os.tmpdir()}` } }, { worker: { state: 'working' } },
    { projection: { liveness: { verdict: 'alive', source: 'execution_host' } } }, { projection: { liveness: { verdict: 'unverifiable', source: 'execution_host' } } },
    { projection: { liveness: { verdict: 'exited', source: 'timeout' } } }, { projection: { dispatchId: 'ctx-other' } },
    { projection: { workspace: { id: 'foreign' } } }, { observation: { exactWorker: false } }, { observation: { status: 'unverifiable' } },
    { terminalResource: { ownerDispatchId: 'ctx-replacement' } }, { terminalResource: { endpointIncarnation: 'process-other' } },
  ]
  for (const changed of changes) {
    for (const key of Object.keys(f.result)) delete f.result[key]
    Object.assign(f.result, structuredClone(original))
    for (const [key, value] of Object.entries(changed)) f.result[key] = typeof value === 'object' && value ? { ...f.result[key], ...value } : value
    assert.throws(observe, undefined, JSON.stringify(changed))
  }
  Object.assign(f.result, structuredClone(original))
  delete f.result.projection
  assert.throws(observe, /projection/)
  Object.assign(f.result, structuredClone(original))
  const task = f.state.issues[issue].roleTasks['close-dev:1']
  f.mail[f.assignment.chatId][0].subject = 'another question'
  assert.throws(observe, /marker/)
  f.mail[f.assignment.chatId][0].subject = task.marker
  for (const changed of [{ dispatchId: 'ctx-other' }, { attempt: 2 }, { roundId: 'round-other' }]) assert.throws(() => native.interruptedAssignmentObservation(f.ctx, f.state, { ...f.request, ...changed }))
  for (const effects of [{ pendingRelease: { status: 'UNKNOWN' } }, { serialOperation: 'merge-unresolved' }, { intents: { 'release-unknown': { kind: 'release', status: 'RUNNING' } } }]) assert.throws(() => native.interruptedAssignmentObservation(f.ctx, { ...f.state, ...effects }, f.request), /Unresolved/)
})
test('recovery supports baseline QA, CAS replay and prevents reuse of the interrupted role chat', () => {
  const f = stoppedFixture(), old = f.state.issues[issue], key = 'close-qa:1'
  delete f.state.issues[issue]
  const a = old.assignments['close-dev:1']
  Object.assign(a, { baseline: true, role: 'close-qa', botId: ROLE_BOTS['close-qa'].id }); delete a.issue
  Object.assign(a.nativeBinding, { role: a.role, botId: a.botId })
  // Real baseline ownership predates the later Close round that dispatched this QA attempt.
  f.state = transition(f.state, 'trigger', trigger('baseline-owner'))
  f.state.baseline = { ...old, roundId: 'round-baseline-owner', ownerRunId: 'run-baseline-owner', baseline: true, stage: 'BASELINE_QA', prod: { sha: a.testedSha, tree: a.testedTree }, assignments: { [key]: a }, attempts: { 'close-qa': 1 }, roleAttempts: { 'close-qa': 1 }, roleTasks: { [key]: { ...old.roleTasks['close-dev:1'], botId: a.botId } } }
  f.request = { roundId: a.roundId, baseline: true, role: a.role, attempt: 1, dispatchId: a.dispatchId }
  const observation = native.interruptedAssignmentObservation(f.ctx, f.state, f.request)
  const temp = mkdtempSync(path.join(os.tmpdir(), 'loop-recovery-cas-'))
  try {
    fs.writeFileSync(path.join(temp, 'state.json'), JSON.stringify(f.state))
    const recovered = transaction(temp, f.state.revision, 'recover-assignment', { ...f.request, observation })
    assert.equal(recovered.revision, f.state.revision + 1)
    assert.equal(recovered.baseline.stage, 'BASELINE_QA')
    assert.equal(recovered.baseline.ownerRunId, 'run-baseline-owner')
    assert.equal(recovered.baseline.qa, null)
    assert.throws(() => transaction(temp, f.state.revision, 'recover-assignment', { ...f.request, observation }), /CAS_CONFLICT/)
    assert.equal(transaction(temp, recovered.revision, 'recover-assignment', { ...f.request, observation }).revision, recovered.revision)
    const question = { id: 'baseline-next', kind: 'role-question', roundId: a.roundId, baseline: true, role: a.role, attempt: 2, actor: 'leader', fromSessionId: 'receipt-leader' }
    const prepared = transition(recovered, 'intent', question), op = prepared.intents[question.id]
    assert.throws(() => transition(prepared, 'reconcile', { id: op.id, observation: { key: op.key, status: 'PRESENT', botId: a.botId, chatId: a.chatId, messageId: 'msg-reused', evidence: 'fixture' } }), /fresh role chat/)
    const next = transition(prepared, 'reconcile', { id: op.id, observation: { key: op.key, status: 'PRESENT', botId: a.botId, chatId: 'fresh-qa-chat', messageId: 'msg-fresh', evidence: 'fixture' } })
    assert.equal(next.baseline.roleAttempts['close-qa'], 2)
  } finally { assert.equal(path.dirname(temp), os.tmpdir()); rmSync(temp, { recursive: true, force: true }) }
})
test('public recover-assignment CLI overwrites caller proof with full native observation, fences CAS and replays without another query', async () => {
  const f = stoppedFixture(), temp = mkdtempSync(path.join(os.tmpdir(), 'loop-recovery-cli-'))
  const realSpawnSync = childProcess.spawnSync, realRead = fs.readFileSync, realpath = fs.realpathSync.native, calls = []
  fs.writeFileSync(path.join(temp, 'state.json'), JSON.stringify(f.state))
  const input = writeInput(temp, { ...f.request, observation: { caller: 'cannot authorize recovery' } })
  // Only external/native responses and the fixed production source path are redirected.
  // Git still checks the real fixture checkout, including its origin/common-dir/tree.
  fs.readFileSync = (file, ...args) => file === LIBRARY ? JSON.stringify({ env: [] }) : realRead(file, ...args)
  fs.realpathSync.native = file => realpath(file === config.source ? f.ctx.cwd : file)
  childProcess.spawnSync = (command, args, options) => {
    if (command !== ORCA) return realSpawnSync(command, args, { ...options, cwd: options.cwd === config.source ? f.ctx.cwd : options.cwd })
    calls.push(args)
    let result
    if (args[0] === 'worktree') { assert.deepEqual(args, ['worktree', 'list', '--repo', `id:${REPO_ID}`, '--json']); result = { worktrees: f.ctx.reg.registered } }
    else if (args[0] === 'bot' && args[1] === 'list') result = { bots: Object.values(ROLE_BOTS) }
    else if (args[0] === 'bot' && args[1] === 'chats') result = { chats: f.chats }
    else if (args[1] === 'worker-show') { assert.deepEqual(args, ['orchestration', 'worker-show', '--dispatch', f.assignment.dispatchId, '--json', '--full']); result = f.result }
    else { assert.deepEqual(args, ['orchestration', 'inbox', '--terminal', handleOf(f.assignment.chatId), '--limit', '100', '--json', '--full']); result = { messages: f.mail[f.assignment.chatId] } }
    return { status: 0, stdout: JSON.stringify({ ok: true, result }) }
  }
  syncBuiltinESMExports()
  try {
    const argv = ['recover-assignment', '--dir', temp, '--input', input, '--expect', String(f.state.revision)]
    const before = fs.readFileSync(path.join(temp, 'state.json'), 'utf8')
    f.result.projection.liveness.verdict = 'unverifiable'
    await assert.rejects(() => main(argv), /Positive native process exit/)
    assert.equal(fs.readFileSync(path.join(temp, 'state.json'), 'utf8'), before)
    f.result.projection.liveness.verdict = 'exited'
    const recovered = await main(argv), a = recovered.issues[issue].assignments['close-dev:1']
    assert.equal(a.status, 'INTERRUPTED')
    assert.equal(a.interruption.projection.liveness.verdict, 'exited')
    assert.equal(a.interruption.caller, undefined)
    assert.equal(a.interruption.worker.startOptions, undefined)
    await assert.rejects(() => main(argv), /CAS_CONFLICT/)
    const nativeQueries = calls.length
    argv[argv.length - 1] = String(recovered.revision)
    assert.equal((await main(argv)).revision, recovered.revision)
    assert.equal(calls.length, nativeQueries)
  } finally {
    fs.readFileSync = realRead; fs.realpathSync.native = realpath; childProcess.spawnSync = realSpawnSync; syncBuiltinESMExports()
    assert.equal(path.dirname(temp), os.tmpdir()); rmSync(temp, { recursive: true, force: true })
  }
})
test('Open identical/overlapping findings merge once, preserving all evidence and native report provenance', () => {
  const a = finding('same', 'Same defect', ['fixture:a', { detail: 'A structured evidence' }]), b = finding('SAME', ' Same   defect ', ['fixture:b', 'fixture:a'])
  const state = openState([a], [b])
  const prepared = transition(state, 'intent', create), op = prepared.intents[create.id]
  operationGate(prepared, op)
  assert.equal(op.findings.length, 1)
  assert.deepEqual(op.findings[0].evidence, ['fixture:a', { detail: 'A structured evidence' }, 'fixture:b'])
  for (const [index, source] of op.findings[0].sources.entries()) {
    const persisted = prepared.reports[source.messageId]
    assert.equal(source.reportDigest, digest(persisted.report))
    assert.deepEqual(persisted.report.findings[source.findingIndex], [a, b][index])
    assert.equal(source.findingDigest, digest([a, b][index]))
    assert.equal(Object.hasOwn(source, 'finding'), false)
  }
  assert.equal(op.sourceReports.length, 2)
  for (const source of op.sourceReports) {
    const persisted = prepared.reports[source.receipt.messageId]
    assert.equal(source.role, persisted.report.role)
    assert.equal(source.reportDigest, digest(persisted.report))
    assert.equal(Object.hasOwn(source, 'report'), false)
    assert.deepEqual(source.receipt, persisted.receipt)
    assert.equal(source.digest, persisted.digest)
    assert.ok(op.body.includes(source.receipt.messageId))
  }
  for (const evidence of ['fixture:a', 'A structured evidence', 'fixture:b']) assert.equal(op.body.split(evidence).length - 1, 1)
  const bodyJSON = JSON.parse(op.body.split('```json\n')[1].split('\n```')[0])
  assert.deepEqual(bodyJSON.snapshot, { sha, tree, snapshotDigest: op.snapshotDigest, inventoryDigest: op.inventoryDigest })
  assert.equal(Object.hasOwn(bodyJSON.snapshot, 'inventory'), false)
  assert.equal(op.snapshotDigest, digest(state.rounds['round-open'].snapshot))
  assert.equal(op.inventoryDigest, digest(state.rounds['round-open'].snapshot.inventory))
  assert.throws(() => transition(prepared, 'intent', { ...create, id: 'second-issue' }), /One combined/)
  const absent = transition(prepared, 'reconcile', { id: op.id, observation: { key: op.key, status: 'ABSENT', evidence: 'fixture:paginated inventory' } })
  const running = transition(absent, 'start-operation', { id: op.id })
  const done = transition(running, 'reconcile', { id: op.id, observation: { key: op.key, status: 'PRESENT', issue: 900002, evidence: 'fixture:created issue' } })
  assert.equal(done.rounds['round-open'].issueCreated, 900002)
  assert.throws(() => transition(done, 'intent', { ...create, id: 'second-issue' }), /One combined/)
  assert.throws(() => transition(done, 'start-operation', { id: op.id }), /query|execution/)
})
test('Open disjoint findings remain distinct and exact verified reports cannot be reduced/tampered/replayed', () => {
  const state = openState([finding('a', 'Defect A', ['fixture:a'])], [finding('b', 'Defect B', ['fixture:b'])])
  const prepared = transition(state, 'intent', create), op = prepared.intents[create.id]
  assert.equal(op.findings.length, 2)
  assert.throws(() => transition(state, 'intent', { ...create, findings: [op.findings[0]] }), /findings|payload/i)
  assert.throws(() => operationGate(prepared, { ...op, body: 'evidence removed' }), /payload|body/i)
  assert.throws(() => operationGate(prepared, { ...op, sourceReports: op.sourceReports.slice(0, 1) }), /provenance|payload|reports/i)
  assert.throws(() => operationGate(prepared, { ...op, snapshotDigest: 'wrong' }), /snapshot|payload/i)
  assert.throws(() => operationGate(prepared, { ...op, key: 'wrong' }), /key|marker/i)
  assert.throws(() => operationGate(prepared, { ...op, marker: 'wrong' }), /key|marker/i)
  const tampered = structuredClone(state)
  tampered.rounds['round-open'].results['open-a'].findings[0].evidence = ['forged']
  assert.throws(() => transition(tampered, 'intent', create), /verified|report|digest/i)
  const replay = structuredClone(state)
  const key = Object.keys(replay.reports)[0]
  replay.reports[key].receipt.taskId = 'foreign-task'
  assert.throws(() => transition(replay, 'intent', create), /verified|report|digest|identity/i)
})
test('issue intent accepts exactly 65536 final characters and rejects one more atomically', () => {
  const sized = n => openState([finding('limit', 'Limit fixture', ['x'.repeat(n)])], [])
  const markerLength = `<!-- orca-loop:${'a'.repeat(64)} -->`.length
  let low = 0, high = 70000
  while (low < high) {
    const n = Math.ceil((low + high) / 2), candidate = sized(n)
    if (issueCreationPayload(candidate, create.roundId).body.length + 2 + markerLength <= 65536) low = n
    else high = n - 1
  }
  const fits = sized(low), prepared = transition(fits, 'intent', create), op = prepared.intents[create.id]
  assert.equal(`${op.body}\n\n${op.marker}`.length, 65536)
  operationGate(prepared, op)
  const tooBig = sized(low + 1)
  const dir = mkdtempSync(path.join(os.tmpdir(), 'loop-body-limit-'))
  try {
    const before = JSON.stringify(tooBig)
    fs.writeFileSync(path.join(dir, 'state.json'), before)
    assert.throws(() => transaction(dir, tooBig.revision, 'intent', create), /65537.*65536/)
    // Caller marker is replaced by the final operation marker; measure the persisted body, not that placeholder.
    assert.throws(() => transaction(dir, tooBig.revision, 'intent', { ...create, marker: 'x' }), /65537.*65536/)
    assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), before)
    assert.equal(tooBig.intents[create.id], undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
test('feature PR preparation checks the final marker and rejects oversized bodies before persistence', () => {
  const state = closeState(), markerLength = `<!-- orca-loop:${'a'.repeat(64)} -->`.length
  const input = { id: 'feature-body-limit', kind: 'feature-pr', roundId: 'round-close', body: 'x'.repeat(65536 - 2 - markerLength), marker: 'x' }
  const op = transition(state, 'intent', input).intents[input.id]
  assert.equal(`${op.body}\n\n${op.marker}`.length, 65536)
  assert.throws(() => transition(state, 'intent', { ...input, body: `${input.body}x` }), /65537.*65536/)
  assert.equal(state.intents[input.id], undefined)
})
test('oversized persisted issue is rejected by gate and execute before RUNNING or native queries', async () => {
  const state = openState([finding('limit', 'Limit fixture', ['x'.repeat(70000)])], [])
  const payload = issueCreationPayload(state, create.roundId), marker = `<!-- orca-loop:${'d'.repeat(64)} -->`
  const op = { ...create, ...payload, key: 'd'.repeat(64), marker, status: 'PREPARED', reconciledAbsent: true }
  state.intents[op.id] = op
  const length = `${op.body}\n\n${marker}`.length, error = new RegExp(`${length}.*65536`)
  assert.throws(() => operationGate(state, op), error)
  assert.throws(() => transition(state, 'start-operation', { id: op.id }), error)
  const dir = mkdtempSync(path.join(os.tmpdir(), 'loop-oversized-gate-'))
  try {
    const before = JSON.stringify(state)
    fs.writeFileSync(path.join(dir, 'state.json'), before)
    const input = writeInput(dir, { id: op.id })
    await assert.rejects(() => main(['execute', '--dir', dir, '--input', input, '--expect', String(state.revision)]), error)
    assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), before)
    assert.equal(Object.hasOwn(state.intents[op.id], 'startedAt'), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
function writeInput(dir, input) {
  const file = path.join(dir, 'input.json')
  fs.writeFileSync(file, JSON.stringify(input))
  return file
}
function legacyIssueState() {
  const state = transition(openState([finding('a', 'Defect A', ['fixture:a'])], [finding('b', 'Defect B', ['fixture:b'])]), 'intent', create)
  // Synthetic pre-upgrade persisted intent, never sent. Its old key cannot be recomputed with the new generator.
  Object.assign(state.intents[create.id], { body: 'legacy-body'.repeat(6500), key: 'c'.repeat(64), marker: `<!-- orca-loop:${'c'.repeat(64)} -->` })
  return state
}
const refreshInput = state => ({ id: create.id, refreshPrepared: true, expectedKey: state.intents[create.id].key })
function issueInventory(issues = []) {
  const calls = []
  return { calls, pages(endpoint) { calls.push(endpoint); return endpoint.startsWith('issues?') ? [issues] : [[]] } }
}
test('reconcile refreshes only an absent never-started PREPARED issue in one CAS; replay is a no-op and the slot stays occupied', () => {
  const state = legacyIssueState(), old = structuredClone(state.intents[create.id]), request = refreshInput(state)
  const ctx = issueInventory(), observation = reconcileObservation(ctx, old, state)
  assert.equal(observation.complete, true)
  assert.equal(observation.marker, old.marker)
  const dir = mkdtempSync(path.join(os.tmpdir(), 'loop-prepared-refresh-'))
  try {
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state))
    const refreshed = transaction(dir, state.revision, 'reconcile', { ...request, observation }), op = refreshed.intents[old.id]
    assert.equal(refreshed.revision, state.revision + 1)
    assert.equal(op.id, old.id)
    assert.equal(op.status, 'PREPARED')
    assert.notEqual(op.key, old.key)
    assert.equal(op.marker, `<!-- orca-loop:${op.key} -->`)
    assert.equal(op.preparedRefresh.previousKey, old.key)
    assert.equal(op.preparedRefresh.previousMarker, old.marker)
    assert.equal(op.preparedRefresh.previousDigest, digest(old))
    assert.deepEqual(op.preparedRefresh.observation, observation)
    assert.equal(op.reconciledAbsent, undefined, 'old absence cannot authorize a write under the new marker')
    operationGate(refreshed, op)
    assert.throws(() => transition(refreshed, 'start-operation', { id: old.id }), /query|execution/i)
    assert.throws(() => transaction(dir, state.revision, 'reconcile', { ...request, observation }), /CAS_CONFLICT/)
    assert.deepEqual(transaction(dir, refreshed.revision, 'reconcile', request), refreshed)
    assert.throws(() => transition(refreshed, 'intent', { ...create, id: 'second-issue' }), /One combined/)
    const absent = transition(refreshed, 'reconcile', { id: old.id, observation: reconcileObservation(ctx, op, refreshed) })
    const running = transition(absent, 'start-operation', { id: old.id })
    const done = transition(running, 'reconcile', { id: old.id, observation: { key: op.key, status: 'PRESENT', issue: 900002, evidence: 'fixture:created-once' } })
    assert.equal(done.rounds[create.roundId].issueCreated, 900002)
    assert.throws(() => transition(done, 'intent', { ...create, id: 'second-after-done' }), /One combined/)
    assert.throws(() => transition(done, 'reconcile', request), /PREPARED|started/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
test('public reconcile and execute recover once after the original leader completed an answer, without relaunching the chat', async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'loop-late-leader-'))
  const realSpawnSync = childProcess.spawnSync, realReadFileSync = fs.readFileSync
  try {
    execFileSync('git', ['init', '--quiet', cwd])
    execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', `https://github.com/${REPO}.git`])
    const state = legacyIssueState(), request = refreshInput(state), old = state.intents[request.id]
    state.config.source = cwd // disposable registered checkout, never the owner's real source or sidecar
    const r = state.rounds[old.roundId], completedChat = { id: r.leaderSessionId, home: false, closed: false, lastSaid: 'Prior completed leader answer' }
    assert.equal(verifyLeaderChat({ botList: () => Object.values(ROLE_BOTS), botChats: () => [completedChat], chatHistory: () => { throw new Error('bound chat must not re-read launch history') } }, state.config, r.leaderSessionId, state, r.roundId), completedChat)
    const file = path.join(cwd, 'state.json'), before = JSON.stringify(state)
    fs.writeFileSync(file, before)
    let unavailable = true, issues = [{ number: 900005, state: 'closed', body: old.marker, html_url: `https://github.com/${REPO}/issues/900005` }], creates = 0
    const calls = []
    fs.readFileSync = (file, ...args) => String(file) === LIBRARY ? JSON.stringify({ env: [{ name: 'GH_TOKEN', value: 'fixture-token-not-real' }] }) : realReadFileSync(file, ...args)
    childProcess.spawnSync = (command, args, options) => {
      // macOS /private aliases and Windows 8.3 names can spell the same temp path differently.
      const actualStat = fs.statSync(options.cwd), expectedStat = fs.statSync(cwd)
      assert.equal(actualStat.dev, expectedStat.dev)
      assert.equal(actualStat.ino, expectedStat.ino)
      if (command === 'git') return realSpawnSync(command, args, options)
      calls.push([command, args])
      if (command === ORCA) {
        // No agent read, chat freshness, role send or launch operation is allowed on this continuation path.
        assert.deepEqual(args, ['worktree', 'list', '--repo', `id:${REPO_ID}`, '--json'])
        return { status: 0, stdout: JSON.stringify({ ok: true, result: { worktrees: [{ repoId: REPO_ID, projectId: PROJECT, hostId: 'local', path: cwd }] } }) }
      }
      assert.equal(command, 'gh')
      if (args[0] === 'api') {
        assert.deepEqual(args, ['api', `repos/${REPO}/issues?state=all&per_page=100`, '--paginate', '--slurp'])
        return unavailable ? { status: 1, stdout: '' } : { status: 0, stdout: JSON.stringify([issues]) }
      }
      assert.deepEqual(args.slice(0, 3), ['issue', 'create', '--repo'])
      assert.deepEqual(args.slice(-2), ['--body-file', '-'])
      assert.equal(options.input.endsWith(`<!-- orca-loop:${JSON.parse(realReadFileSync(file, 'utf8')).intents[old.id].key} -->`), true)
      creates++
      issues = [{ number: 900006, state: 'open', body: options.input, html_url: `https://github.com/${REPO}/issues/900006` }]
      return { status: 0, stdout: issues[0].html_url }
    }
    syncBuiltinESMExports()
    const run = (command, input, revision) => main([command, '--dir', cwd, '--input', writeInput(cwd, input), '--expect', String(revision)])
    await assert.rejects(() => run('reconcile', request, state.revision), /Controlled command failed/)
    assert.equal(realReadFileSync(file, 'utf8'), before)
    unavailable = false
    await assert.rejects(() => run('reconcile', request, state.revision), /ABSENT/)
    assert.equal(realReadFileSync(file, 'utf8'), before)
    issues = []
    // A caller-supplied proof is ignored; native pages remain authoritative.
    const refreshed = await run('reconcile', { ...request, observation: { status: 'PRESENT' } }, state.revision)
    assert.equal(refreshed.intents[old.id].preparedRefresh.observation.status, 'ABSENT')
    assert.equal(refreshed.rounds[r.roundId].leaderObservation.messageDigest, r.leaderObservation.messageDigest)
    const callCount = calls.length
    assert.deepEqual(await run('reconcile', request, refreshed.revision), refreshed)
    assert.equal(calls.length, callCount, 'exact replay needs neither credentials nor native I/O')
    const done = await run('execute', { id: old.id }, refreshed.revision)
    assert.equal(done.intents[old.id].status, 'DONE')
    assert.equal(done.rounds[r.roundId].issueCreated, 900006)
    await assert.rejects(() => run('execute', { id: old.id }, done.revision), /already created/)
    assert.equal(creates, 1)
  } finally {
    childProcess.spawnSync = realSpawnSync; fs.readFileSync = realReadFileSync
    syncBuiltinESMExports()
    rmSync(cwd, { recursive: true, force: true })
  }
})
test('prepared issue refresh rejects started, uncertain, done, present, incomplete, changed-key and second-slot cases', () => {
  const state = legacyIssueState(), op = state.intents[create.id], request = refreshInput(state)
  const observation = reconcileObservation(issueInventory(), op, state)
  for (const status of ['RUNNING', 'UNKNOWN', 'DONE']) {
    const changed = structuredClone(state); changed.intents[op.id].status = status
    assert.throws(() => transition(changed, 'reconcile', { ...request, observation }), /PREPARED|started/)
  }
  for (const startedAt of [null, undefined, '2026-12-01T00:00:00Z']) {
    const changed = structuredClone(state); changed.intents[op.id].startedAt = startedAt
    assert.throws(() => transition(changed, 'reconcile', { ...request, observation }), /PREPARED|started/)
  }
  for (const changed of [{ status: 'UNKNOWN' }, { status: 'PRESENT' }, { complete: false }, { marker: 'foreign' }, { key: 'foreign' }, { revision: state.revision + 1 }, { repo: 'other/repo' }]) {
    assert.throws(() => transition(state, 'reconcile', { ...request, observation: { ...observation, ...changed } }), /ABSENT|identity|complete|marker|revision/)
  }
  const present = reconcileObservation(issueInventory([{ number: 900003, state: 'closed', body: op.marker, html_url: `https://github.com/${REPO}/issues/900003` }]), op, state)
  assert.equal(present.status, 'PRESENT', 'a closed issue with the old marker still blocks refresh')
  assert.throws(() => transition(state, 'reconcile', { ...request, observation: present }), /ABSENT/)
  assert.throws(() => transition(state, 'reconcile', { ...request, expectedKey: 'f'.repeat(64), observation }), /key|Key/)
  assert.throws(() => transition(state, 'reconcile', { ...request, body: 'caller replacement', observation }), /field|input/i)
  const second = structuredClone(state); second.intents.second = { ...op, id: 'second' }
  assert.throws(() => transition(second, 'reconcile', { ...request, observation }), /one|One|slot/)
  const issued = structuredClone(state); issued.rounds[op.roundId].issueCreated = 900003
  assert.throws(() => transition(issued, 'reconcile', { ...request, observation }), /already|issue/i)
})
test('issue marker absence requires complete well-formed native pages, including closed issues and later pages', () => {
  const state = legacyIssueState(), op = state.intents[create.id]
  for (const pages of [null, [], [null], [[{ number: 1, state: 'open', body: 42 }]], [[{ number: 1, state: 'open', body: null, html_url: 'https://other.invalid/1' }]], [[{ number: 1, state: 'open', body: op.marker, html_url: `https://github.com/${REPO}/issues/1` }], [{ number: 1, state: 'closed', body: null, html_url: `https://github.com/${REPO}/issues/1` }]]]) {
    assert.throws(() => reconcileObservation({ pages: () => pages }, op, state), /complete|inventory|identity|body|malformed/i)
  }
  const present = reconcileObservation({ pages: () => [[], [{ number: 900004, state: 'closed', body: op.marker, html_url: `https://github.com/${REPO}/issues/900004` }]] }, op, state)
  assert.equal(present.status, 'PRESENT')
  assert.equal(present.issue, 900004)
})
test('Open existing open issue links/titles still block creation after merging', () => {
  const a = finding('same', 'Existing defect', ['fixture:a']), b = { ...a, evidence: ['fixture:b'], relatedIssueNumbers: [42] }
  const inventory = { issues: [{ number: 42, title: 'Existing defect', state: 'open' }], prs: [] }
  assert.throws(() => transition(openState([a], [b], inventory), 'intent', create), /tracked|existing/i)
  assert.throws(() => transition(openState([a], [a], inventory), 'intent', create), /tracked|existing/i)
})
test('fresh leader chat is bound to exactly one round; exact trigger replay remains a no-op', () => {
  const state = closeState(), old = trigger('close'), fresh = { ...trigger('other', 'Open'), leaderSessionId: old.leaderSessionId }
  const bot = config.roles.leader, ctx = { botList: () => [{ ...bot, paused: false }], botChats: () => [{ id: old.leaderSessionId, home: false, closed: false, createdAt: '2020-01-01', lastAsked: 'prior round' }] }
  assert.deepEqual(transition(state, 'trigger', old), state)
  assert.throws(() => verifyLeaderChat(ctx, config, fresh.leaderSessionId, state, fresh.roundId), /fresh|round|used/i)
  assert.throws(() => transition(state, 'trigger', fresh), /fresh|round|used/i)
  assert.throws(() => transition(state, 'trigger', { ...old, snapshot: { ...old.snapshot, sha: 'c'.repeat(40) } }), /Conflicting duplicate/)
  assert.doesNotThrow(() => transition(state, 'trigger', trigger('other', 'Open')))
})
test('native initial launch excludes old unconsumed history, binds static automation marker and tolerates current initialization', () => {
  const bot = config.roles.leader, id = 'fresh-native', state = initial(config)
  const launchMessage = { kind: 'message', role: 'user', text: `orca-loop/launch/v1:${AUTOMATIONS.Close}:Close\nRun the approved Close round.` }
  const history = { orcaSessionId: id, kind: 'chat', limited: false, state: 'working', entries: [launchMessage, { kind: 'message', role: 'assistant', text: 'Inspecting the initial runtime state.' }, { kind: 'tool', name: 'exec_command', state: 'completed' }] }
  const automation = { id: AUTOMATIONS.Close, prompt: launchMessage.text, bot: { botId: bot.id, runsIn: 'new' }, reuseSession: false, executionTargetType: 'local', executionTargetId: 'local' }
  const run = { id: 'native-run-initial', automationId: AUTOMATIONS.Close, chatSessionId: id, sessionKind: 'chat', status: 'completed', trigger: 'manual', createdAt: 1, startedAt: 2, dispatchedAt: 3, launchedAt: 4, outputSnapshot: { truncated: false }, error: null }
  const ctx = { botList: () => [{ ...bot, paused: false }], botChats: () => [{ id, home: false, closed: false, lastAsked: launchMessage.text, lastSaid: '' }], chatHistory: () => history, automation: () => automation, automationRuns: queried => queried === AUTOMATIONS.Close ? [run] : [] }
  const input = { type: 'Close', automationId: AUTOMATIONS.Close, leaderSessionId: id }
  const observed = native.leaderLaunch(ctx, state, input)
  assert.equal(observed.eventId, id); assert.equal(observed.roundId, `round-${id}`); assert.equal(observed.runId, `run-${id}`)
  const active = transition(state, 'trigger', { ...observed, snapshot: { sha, tree, inventory: { issues: [], prs: [] } } })
  assert.equal(active.rounds[observed.roundId].leaderObservation.messageDigest, digest(launchMessage))
  const resumeCtx = { ...ctx, chatHistory: () => { throw new Error('bound round must not re-read initial history') } }
  assert.equal(native.leaderLaunch(resumeCtx, active, input).leaderObservation.messageDigest, digest(launchMessage))
  for (const changed of [{ limited: true }, { state: 'idle' }, { entries: [launchMessage, { kind: 'message', role: 'assistant', text: 'old final answer' }, { kind: 'message', role: 'user', text: 'second round' }] }, { entries: [{ ...launchMessage, text: 'old question without this automation marker' }] }]) {
    assert.throws(() => native.leaderLaunch({ ...ctx, chatHistory: () => ({ ...history, ...changed }) }, state, input), /fresh|prior|launch|incomplete|shortened/i)
  }
  assert.throws(() => native.leaderLaunch({ ...ctx, botChats: () => [{ id, home: false, closed: false, lastAsked: 'old question', lastSaid: 'old completed response' }] }, state, input), /prior|launch/i)
  assert.throws(() => native.leaderLaunch({ ...ctx, chatHistory: undefined }, state, input), /history unavailable/i)
})
function shortenedLaunchFixture() {
  const id = '76f9048b-e85f-43b9-a6ac-db021cb38eb6', automationId = AUTOMATIONS.Close
  const prompt = `orca-loop/launch/v1:${automationId}:Close\nSynthetic complete static launch.`.padEnd(1541, '.')
  const automation = { id: automationId, prompt, bot: { botId: ROLE_BOTS.leader.id, runsIn: 'new' }, reuseSession: false, executionTargetType: 'local', executionTargetId: 'local' }
  const run = { id: 'a50e51bb-72a8-4d05-9754-e46b1a1d3b51', automationId, chatSessionId: id, sessionKind: 'chat', status: 'completed', trigger: 'manual', createdAt: 1796089758372, startedAt: 1796089758397, dispatchedAt: 1796089758410, launchedAt: 1796089758423, outputSnapshot: { truncated: false }, error: null }
  const tool = shortened => ({ kind: 'tool', name: 'exec_command', state: 'completed', ...(shortened ? { shortened: true } : {}) })
  const assistant = () => ({ kind: 'message', role: 'assistant', text: 'Current launch initialization.' })
  const history = { orcaSessionId: id, kind: 'chat', limited: true, state: 'working', entries: [{ kind: 'message', role: 'user', text: prompt }, assistant(), tool(true), tool(false), tool(true), assistant(), tool(true), tool(true), tool(false), tool(false), assistant(), tool(false)] }
  const chat = { id, home: false, closed: false, lastAsked: prompt, lastSaid: '' }
  const ctx = { botList: () => Object.values(ROLE_BOTS), botChats: () => [chat], chatHistory: () => history, automation: () => automation, automationRuns: queried => queried === automationId ? [run] : [], gh: endpoint => endpoint === 'branches/dev' ? { commit: { sha } } : { sha, commit: { tree: { sha: tree } } }, pages: () => [[]] }
  const input = { type: 'Close', automationId, leaderSessionId: id }
  return { ctx, input, history, automation, run, chat }
}
test('old active unconsumed chat without an exact native automation execution cannot trigger', () => {
  const id = 'old-unconsumed', bot = config.roles.leader, launchText = `orca-loop/launch/v1:${AUTOMATIONS.Close}:Close`, history = { orcaSessionId: id, kind: 'chat', limited: false, state: 'working', entries: [{ kind: 'message', role: 'user', text: launchText }] }
  const ctx = { botList: () => [{ ...bot, paused: false }], botChats: () => [{ id, home: false, closed: false, lastAsked: launchText, lastSaid: '' }], chatHistory: () => history }
  assert.throws(() => native.leaderLaunch(ctx, initial(config), { type: 'Close', automationId: AUTOMATIONS.Close, leaderSessionId: id }), /automation|launch|binding/i)
})
test('Owner 12-entry limited wire with only shortened tools binds exact native automation launch and triggers once', () => {
  const f = shortenedLaunchFixture(), state = initial(config)
  assert.equal(f.history.entries.length, 12)
  assert.doesNotThrow(() => native.leaderLaunch(f.ctx, state, f.input))
  const observed = native.triggerObservation(f.ctx, state, f.input)
  const active = transition(state, 'trigger', observed)
  assert.equal(active.rounds[observed.roundId].leaderObservation.automationLaunch.executionId, f.run.id)
  assert.notEqual(observed.runId, f.run.id)
  const replay = native.triggerObservation({ ...f.ctx, gh: () => { throw new Error('Replay must retain pinned snapshot') } }, active, f.input)
  assert.deepEqual(transition(active, 'trigger', replay), active)
})
test('real active dispatched automation with null outputSnapshot and complete fresh chat is accepted', () => {
  const f = shortenedLaunchFixture(), id = '6517d679-e141-41e3-ae6d-40ff854652a7'
  const prompt = f.automation.prompt
  f.input.leaderSessionId = id
  f.history = { orcaSessionId: id, kind: 'chat', limited: false, state: 'working', entries: [
    { kind: 'message', role: 'user', text: prompt },
    { kind: 'message', role: 'assistant', text: 'Inspecting the initial runtime state.' },
    { kind: 'tool', name: 'exec_command', state: 'completed' },
    { kind: 'tool', name: 'exec_command', state: 'running' },
  ] }
  f.ctx.chatHistory = () => f.history
  f.chat.id = id
  f.run.id = 'a2781d3f-99fa-47f5-83a0-ac7b0d1e9741'
  f.run.chatSessionId = id
  f.run.status = 'dispatched'
  f.run.outputSnapshot = null
  f.run.createdAt = 1796092326943
  f.run.startedAt = 1796092326965
  f.run.dispatchedAt = 1796092326982
  f.run.launchedAt = 1796092326982
  f.run.trigger = 'manual'
  const observed = native.triggerObservation(f.ctx, initial(config), f.input)
  const active = transition(initial(config), 'trigger', observed)
  assert.equal(active.rounds[observed.roundId].leaderObservation.automationLaunch.status, 'dispatched')
  assert.equal(active.rounds[observed.roundId].leaderObservation.automationLaunch.outputPending, true)
})
test('tool-shortened launch rejects omitted/old/truncated messages and unknown, duplicate or mismatched native launch bindings', () => {
  const reject = mutate => {
    const f = shortenedLaunchFixture(); mutate(f)
    assert.throws(() => native.triggerObservation(f.ctx, initial(config), f.input), /native|launch|history|conversation|marker|automation|prompt|binding/i)
  }
  reject(f => { f.history.entries[0].shortened = true })
  reject(f => { f.history.entries[0].truncated = true })
  reject(f => { f.history.limited = false })
  reject(f => { f.history.entries[0].text += 'changed launch' })
  reject(f => { f.history.entries.push({ kind: 'message', role: 'user', text: 'another round' }) })
  reject(f => { f.history.entries.shift() })
  reject(f => { f.history.entries.push(...Array.from({ length: 100 }, () => ({ kind: 'tool', shortened: true }))) })
  reject(f => { f.history.entries.forEach(e => { delete e.shortened }) })
  reject(f => { f.history.state = 'done' })
  reject(f => { f.chat.lastSaid = 'previous completed response' })
  reject(f => { f.ctx.automationRuns = () => [] })
  reject(f => { f.ctx.automationRuns = queried => queried === AUTOMATIONS.Close ? [f.run, { ...f.run, id: 'duplicate-chat-launch' }] : [] })
  reject(f => { f.ctx.automationRuns = queried => queried === AUTOMATIONS.Close ? [f.run, f.run] : [] })
  reject(f => { f.ctx.automationRuns = () => undefined })
  for (const changed of [{ automationId: AUTOMATIONS.Open }, { chatSessionId: 'other' }, { sessionKind: 'terminal' }, { status: 'failed' }, { status: 'unknown' }, { launchedAt: null }, { createdAt: 0 }, { error: 'launch failed' }, { outputSnapshot: { truncated: true } }]) reject(f => Object.assign(f.run, changed))
  for (const changed of [{ id: AUTOMATIONS.Open }, { reuseSession: true }, { prompt: 'old saved prompt' }, { bot: { botId: ROLE_BOTS.leader.id, runsIn: 'chat' } }, { executionTargetId: 'remote' }]) reject(f => Object.assign(f.automation, changed))
  const f = shortenedLaunchFixture(), observed = native.triggerObservation(f.ctx, initial(config), f.input)
  observed.leaderObservation.automationLaunch.chatId = 'other'
  assert.throws(() => transition(initial(config), 'trigger', observed), /binding/i)
})
test('closed native role chat consumes only its question attempt and permits exact fresh retry assignment', () => {
  let state = transition(initial(config), 'trigger', trigger('retry', 'Open'))
  const role = 'open-a', bot = config.roles[role]
  const question = { id: 'question-expired', kind: 'role-question', role, attempt: 1, roundId: 'round-retry', actor: 'leader', fromSessionId: 'retry' }
  state = transition(state, 'intent', question)
  const op = state.intents[question.id]
  const ctx = { botList: () => [{ ...bot, paused: false }], botChats: () => [{ id: 'expired-chat', home: false, closed: true }], mailbox: id => id === 'expired-chat' ? [questionMail(op, 'expired-chat')] : [] }
  const initialActive = { ...ctx, botChats: () => [{ id: 'expired-chat', home: false, closed: false }] }
  state = transition(state, 'reconcile', { id: op.id, observation: reconcileObservation(initialActive, op, state) })
  assert.throws(() => transition(state, 'intent', { ...question, id: 'premature-fresh', attempt: 2 }), /unassigned|settled/i)
  const observation = reconcileObservation(ctx, op, state)
  assert.equal(observation.closed, true)
  state = transition(state, 'reconcile', { id: op.id, observation })
  const assignment = { role, roundId: 'round-retry', runId: 'run-retry', attempt: 1, taskId: op.id, dispatchId: op.id, workerId: bot.id, botId: bot.id, chatId: 'expired-chat', testedSha: sha, testedTree: tree }
  assert.throws(() => botTaskAssignment(ctx, state, assignment), /fresh|chat/i)
  assert.throws(() => transition(state, 'assign', assignment), /closed|chat/i)
  const retry = { ...question, id: 'question-fresh', attempt: 2 }
  state = transition(state, 'intent', retry)
  const next = state.intents[retry.id]
  const live = { ...ctx, botChats: () => [{ id: 'fresh-chat', home: false, closed: false }], mailbox: id => id === 'fresh-chat' ? [questionMail(next, 'fresh-chat')] : [] }
  state = transition(state, 'reconcile', { id: next.id, observation: reconcileObservation(live, next, state) })
  const freshAssignment = { ...assignment, taskId: next.id, dispatchId: next.id, attempt: 2, chatId: 'fresh-chat' }
  botTaskAssignment(live, state, freshAssignment)
  assert.throws(() => transition(state, 'assign', { ...freshAssignment, attempt: 3 }), /attempt|question/i)
  const assigned = transition(state, 'assign', freshAssignment)
  assert.equal(assigned.rounds['round-retry'].assignments['open-a:2'].status, 'RUNNING')
  assert.throws(() => transition(assigned, 'intent', { ...question, id: 'question-running', attempt: 3 }), /settled|running|unassigned/i)
  assert.throws(() => transition(assigned, 'reconcile', { id: next.id, observation: { ...reconcileObservation(live, next, assigned), closed: true } }), /running|settled|skipped/i)
  const unknown = transition(transition(initial(config), 'trigger', trigger('retry', 'Open')), 'intent', question)
  const fenced = transition(unknown, 'reconcile', { id: question.id, observation: { key: unknown.intents[question.id].key, status: 'UNKNOWN', evidence: 'fixture uncertain send' } })
  assert.throws(() => transition(fenced, 'intent', { ...question, id: 'skip-unknown', attempt: 2 }), /attempt|question/i)
})
test('role send uses only the round leader chat identity', () => {
  const op = { fromSessionId: 'leader-chat' }
  assert.deepEqual(native.roleSendIdentity(op, { ORCA_AGENT_SESSION_ID: 'leader-chat', ORCA_BOT_TOOLS_TOKEN: 'token', ORCA_MCP_TOKEN: 'other' }), { ORCA_AGENT_SESSION_ID: 'leader-chat', ORCA_BOT_TOOLS_TOKEN: 'token' })
  for (const env of [{}, { ORCA_AGENT_SESSION_ID: 'other-chat', ORCA_BOT_TOOLS_TOKEN: 'token' }, { ORCA_AGENT_SESSION_ID: 'leader-chat' }, { ORCA_AGENT_SESSION_ID: 'leader-chat', ORCA_BOT_TOOLS_TOKEN: '' }])
    assert.throws(() => native.roleSendIdentity(op, env), /leader chat/i)
})
test('role question discovery reads native chat mailboxes and fails closed on foreign or duplicate markers', () => {
  let state = transition(initial(config), 'trigger', trigger('mail', 'Open'))
  const role = 'open-b', bot = config.roles[role]
  state = transition(state, 'intent', { id: 'question-mail', kind: 'role-question', role, attempt: 1, roundId: 'round-mail', actor: 'leader', fromSessionId: 'mail' })
  const op = state.intents['question-mail']
  const fixture = (chats, mail) => ({ botList: () => [{ ...bot, paused: false }], botChats: () => chats, mailbox: id => mail[id] || [] })
  const stale = Date.parse(op.preparedAt) - 11 * 60 * 1000
  const absent = reconcileObservation(fixture([{ id: 'home', home: true }, { id: 'stale', home: false, closed: false, lastActivityAt: stale }, { id: 'other', home: false, closed: false }], { home: [questionMail(op, 'home')], stale: [questionMail(op, 'stale')], other: [] }), op, state)
  assert.equal(absent.status, 'ABSENT')
  assert.equal(absent.complete, true)
  const present = reconcileObservation(fixture([{ id: 'fresh', home: false, closed: false }], { fresh: [questionMail(op, 'fresh')] }), op, state)
  assert.deepEqual([present.status, present.chatId, present.messageId, present.botId], ['PRESENT', 'fresh', 'msg-q-fresh', bot.id])
  assert.throws(() => reconcileObservation(fixture([{ id: 'fresh', home: false, closed: false }], { fresh: [questionMail(op, 'fresh', 'someone-else')] }), op, state), /another caller/i)
  assert.throws(() => reconcileObservation(fixture([{ id: 'one', home: false, closed: false }, { id: 'two', home: false, closed: false }], { one: [questionMail(op, 'one')], two: [questionMail(op, 'two')] }), op, state), /duplicate/i)
  assert.throws(() => transition(state, 'reconcile', { id: op.id, observation: { ...present, messageId: undefined } }), /message id/i)
})
test('proven-undelivered role question consumes only its attempt after the settle window and is terminal', () => {
  let state = transition(initial(config), 'trigger', trigger('lost', 'Open'))
  const role = 'open-a', bot = config.roles[role]
  const question = { id: 'question-lost', kind: 'role-question', role, attempt: 1, roundId: 'round-lost', actor: 'leader', fromSessionId: 'lost' }
  state = transition(state, 'intent', question)
  const op = state.intents[question.id]
  const absent = (since = null, complete = true) => ({ key: op.key, status: 'ABSENT', evidence: 'fixture mailbox', complete, since, observedAt: new Date().toISOString() })
  state = transition(state, 'reconcile', { id: op.id, observation: absent() })
  state = transition(state, 'start-operation', { id: op.id })
  state = transition(state, 'reconcile', { id: op.id, observation: { key: op.key, status: 'UNKNOWN', evidence: 'fixture uncertain send' } })
  const early = transition(state, 'reconcile', { id: op.id, observation: absent() })
  assert.equal(early.intents[op.id].status, 'UNKNOWN')
  assert.throws(() => transition(early, 'intent', { ...question, id: 'question-lost-early', attempt: 2 }), /attempt|question|settled|unassigned/i)
  const aged = structuredClone(state)
  aged.intents[op.id].startedAt = new Date(Date.now() - ROLE_SEND_SETTLE_MS - 1000).toISOString()
  const window = new Date(Date.parse(aged.intents[op.id].startedAt) - 10 * 60 * 1000).toISOString()
  assert.equal(transition(aged, 'reconcile', { id: op.id, observation: absent(window, false) }).intents[op.id].status, 'UNKNOWN')
  assert.equal(transition(aged, 'reconcile', { id: op.id, observation: absent(new Date().toISOString()) }).intents[op.id].status, 'UNKNOWN')
  const settled = transition(aged, 'reconcile', { id: op.id, observation: absent(window) })
  assert.equal(settled.intents[op.id].status, 'ABSENT')
  assert.equal(settled.rounds['round-lost'].roleTasks['open-a:1'].absent, true)
  assert.throws(() => transition(settled, 'reconcile', { id: op.id, observation: { key: op.key, status: 'PRESENT', evidence: 'late', botId: bot.id, chatId: 'late-chat', messageId: 'msg-late', closed: false } }), /terminal/i)
  const assignment = { role, roundId: 'round-lost', runId: 'run-lost', attempt: 1, taskId: op.id, dispatchId: op.id, workerId: bot.id, botId: bot.id, chatId: null, testedSha: sha, testedTree: tree }
  assert.throws(() => botTaskAssignment({ botList: () => [{ ...bot, paused: false }] }, settled, assignment), /never delivered/i)
  const retried = transition(settled, 'intent', { ...question, id: 'question-lost-2', attempt: 2 })
  assert.equal(retried.intents['question-lost-2'].status, 'PREPARED')
  assert.throws(() => transition(retried, 'intent', { ...question, id: 'question-lost-3', attempt: 3 }), /attempt|question|settled|unassigned/i)
})
test('Open bot answer comes only from the native reply threaded to the exact question', () => {
  let state = transition(initial(config), 'trigger', trigger('answer', 'Open'))
  const role = 'open-a', bot = config.roles[role]
  const question = { id: 'question-answer', kind: 'role-question', role, attempt: 1, roundId: 'round-answer', actor: 'leader', fromSessionId: 'answer' }
  state = transition(state, 'intent', question)
  state = transition(state, 'reconcile', { id: question.id, observation: { key: state.intents[question.id].key, status: 'PRESENT', evidence: 'fixture', botId: bot.id, chatId: 'answer-chat', messageId: 'msg-q-answer', closed: false } })
  const assignment = { protocolVersion: 1, role, roundId: 'round-answer', runId: 'run-answer', attempt: 1, taskId: question.id, dispatchId: question.id, workerId: bot.id, botId: bot.id, chatId: 'answer-chat', testedSha: sha, testedTree: tree }
  state = transition(state, 'assign', assignment)
  const report = { ...assignment, verdict: 'PASS', checks: [{ name: 'review', status: 'success', evidence: 'fixture' }], evidence: ['fixture'], notRun: [], nextAction: 'leader merge', findings: [] }
  const ctxWith = mail => ({ botList: () => [{ ...bot, paused: false }], botChats: () => [], mailbox: id => id === 'answer' ? mail : [] })
  const good = answerMail(bot.name, 'answer-chat', 'answer', 'msg-q-answer', JSON.stringify(report))
  assert.match(botAnswerReceipt(ctxWith([good]), state, report).messageId, /^bot-answer:/)
  assert.match(botAnswerReceipt(ctxWith([{ ...good, body: '```json\n' + JSON.stringify(report) + '\n```' }]), state, report).messageId, /^bot-answer:/)
  for (const wrong of [{ thread_id: 'msg-other' }, { from_handle: handleOf('other-chat') }, { to_handle: handleOf('other-leader') }, { payload: JSON.stringify({ botAnswer: { from: 'open-b' } }) }, { body: 'PASS, see above' }])
    assert.throws(() => botAnswerReceipt(ctxWith([{ ...good, ...wrong }]), state, report), /not returned/i)
  assert.throws(() => botAnswerReceipt(ctxWith([good, { ...good, id: 'msg-a-second', body: JSON.stringify({ ...report, nextAction: 'other' }) }]), state, report), /conflicting/i)
  assert.throws(() => botAnswerReceipt(ctxWith([good]), state, { ...report, nextAction: 'tampered' }), /differs from native/i)
})
function promotionFixture(target) {
  const headRef = { test: 'dev', prod: 'test', main: 'prod' }[target], baseRef = target
  const baseSha = 'c'.repeat(40), baseTree = 'd'.repeat(40), calls = []
  let state = closeState()
  state.issues[issue] = { issue, roundId: 'round-close', ownerRunId: 'run-close', stage: target === 'test' ? 'DEV_MERGED' : target === 'main' ? 'PROD_READY' : 'CANDIDATE_QA_PASS', [headRef]: { sha, tree }, qa: { verdict: 'PASS', testedSha: sha, testedTree: tree }, assignments: {}, roleTasks: {}, attempts: {} }
  if (target === 'main') state.candidate = { id: 'candidate-main', prodSha: sha, testedTree: tree, baseline: false, issue, roundId: 'round-close', gate: { phase: 'stable', revision: 9, evidence: { stable: { status: 'confirmed' } } } }
  const ctx = {
    prs: [], ci: 'success', calls,
    gh(endpoint) {
      calls.push(endpoint)
      if (endpoint === `branches/${headRef}`) return { commit: { sha } }
      if (endpoint === `branches/${baseRef}`) return { commit: { sha: baseSha } }
      if (endpoint === `commits/${sha}`) return { sha, commit: { tree: { sha: tree } } }
      if (endpoint === `commits/${baseSha}`) return { sha: baseSha, commit: { tree: { sha: baseTree } } }
      if (endpoint === 'actions/runs/303') return { id: 303, path: '.github/workflows/ci.yml', head_sha: sha, repository: { full_name: REPO }, status: 'completed', conclusion: this.ci }
      if (endpoint.startsWith('pulls/')) return this.prs.find(pr => pr.number === Number(endpoint.split('/')[1]))
      throw new Error(`Unexpected fixture endpoint ${endpoint}`)
    },
    pages(endpoint) {
      calls.push(endpoint)
      if (endpoint.includes('/check-runs?')) return [{ check_runs: [{ app: { slug: 'github-actions' }, head_sha: sha, details_url: `https://github.com/${REPO}/actions/runs/303` }] }]
      if (endpoint.startsWith('actions/runs/303/jobs?')) return [{ jobs: REQUIRED_CHECKS.map(name => ({ name, head_sha: sha, status: 'completed', conclusion: this.ci })) }]
      if (endpoint.startsWith('pulls?')) return [this.prs]
      if (endpoint.startsWith('issues?')) return [[]]
      throw new Error(`Unexpected fixture pages ${endpoint}`)
    },
  }
  return { ctx, state, headRef, baseRef, baseSha, baseTree, input: { id: `create-${target}`, kind: `promote-${target}-pr`, roundId: 'round-close', issue, ...(target === 'main' ? { candidateId: state.candidate.id, gateRevision: 9 } : {}) } }
}
for (const target of ['test', 'prod', 'main']) test(`production ${target} promotion PR create/recover binds native exact head/base/tree/QA/CI and merge`, () => {
  const { ctx, state, input, headRef, baseRef, baseSha, baseTree } = promotionFixture(target)
  assert.equal(typeof native.promotionPRIntent, 'function', 'production promotion creation controller is required')
  const request = native.promotionPRIntent(ctx, state, input)
  assert.equal(request.headSha, sha); assert.equal(request.headTree, tree)
  assert.equal(request.baseSha, baseSha); assert.equal(request.baseTree, baseTree)
  let flow = transition(state, 'intent', request), op = flow.intents[input.id]
  const createArgs = gitHubWriteArgs(op)
  assert.deepEqual(createArgs.slice(0, 8), ['pr', 'create', '--repo', REPO, '--base', baseRef, '--head', headRef])
  assert.deepEqual(createArgs.slice(-2), ['--body-file', '-'])
  assert.equal(createArgs.some(a => a.includes(op.marker) || a === op.body), false)
  assert.throws(() => transition(flow, 'intent', { ...request, id: 'second-create' }), /promotion|exists|operation/i)
  const absent = reconcileObservation(ctx, op, flow)
  assert.equal(absent.status, 'ABSENT')
  flow = transition(flow, 'reconcile', { id: op.id, observation: absent })
  flow = transition(flow, 'start-operation', { id: op.id })
  flow = transition(flow, 'reconcile', { id: op.id, observation: { key: op.key, status: 'UNKNOWN', evidence: 'fixture lost create receipt' } })
  assert.throws(() => transition(flow, 'start-operation', { id: op.id }), /query|execution/i)
  assert.throws(() => transition(flow, 'intent', { ...request, id: 'blind-retry' }), /promotion|operation/i)
  const pr = { number: target === 'test' ? 201 : 202, body: op.marker, html_url: `https://github.com/${REPO}/pull/${target === 'test' ? 201 : 202}`, state: 'open', head: { sha, ref: headRef, repo: { full_name: REPO } }, base: { sha: baseSha, ref: baseRef, repo: { full_name: REPO } } }
  ctx.prs = [pr]
  const present = reconcileObservation(ctx, op, flow)
  assert.equal(present.pr, pr.number)
  const restored = transition(flow, 'reconcile', { id: op.id, observation: present })
  const merge = { id: `merge-${target}`, kind: `promote-${target}`, roundId: 'round-close', issue, creationIntentId: op.id }
  const mergedIntent = transition(restored, 'intent', merge), mergeOp = mergedIntent.intents[merge.id]
  assert.equal(mergeOp.pr, pr.number)
  assert.equal(mergeOp.creationIntentId, op.id)
  operationGate(mergedIntent, mergeOp)
  assert.deepEqual(gitHubWriteArgs(mergeOp), ['pr', 'merge', String(pr.number), '--repo', REPO, '--merge', '--match-head-commit', sha])
  assert.equal(reconcileObservation(ctx, mergeOp, mergedIntent).status, 'ABSENT')
  for (const changed of [{ head: { ...pr.head, sha: baseSha } }, { base: { ...pr.base, ref: 'foreign' } }, { base: { ...pr.base, sha } }]) {
    ctx.prs = [{ ...pr, ...changed }]
    assert.throws(() => reconcileObservation(ctx, op, flow), /identity|head|base/i)
  }
  ctx.prs = [pr, { ...pr, number: 299 }]
  assert.throws(() => reconcileObservation(ctx, op, flow), /Duplicate|marker/i)
  assert.throws(() => transition(state, 'intent', merge), /creation|promotion|PR/i)
  const staleQA = structuredClone(state); staleQA.issues[issue].qa.testedTree = baseTree
  assert.throws(() => native.promotionPRIntent(ctx, staleQA, input), /QA|tree/i)
  assert.throws(() => transition(state, 'intent', { ...request, headTree: baseTree }), /head|tree|QA|stable candidate/i)
  assert.throws(() => transition(state, 'intent', { ...request, baseRef: 'dev' }), /base|promotion/i)
  ctx.prs = [{ ...pr, body: 'another owner marker' }]
  assert.throws(() => reconcileObservation(ctx, op, flow), /Conflicting|existing/i)
  if (target === 'main') {
    const noStable = structuredClone(state); noStable.candidate.gate.evidence.stable = null
    assert.throws(() => native.promotionPRIntent(ctx, noStable, input), /stable|candidate/i)
    const wrongCandidate = structuredClone(state); wrongCandidate.candidate.id = 'foreign'
    assert.throws(() => native.promotionPRIntent(ctx, wrongCandidate, input), /stable|candidate/i)
    const rollbackPending = structuredClone(state); rollbackPending.pendingRelease = { phase: 'rollback', status: 'UNKNOWN' }
    assert.throws(() => native.promotionPRIntent(ctx, rollbackPending, input), /rollback|release/i)
  }
  ctx.prs = [pr]
  const mergeReady = transition(mergedIntent, 'reconcile', { id: mergeOp.id, observation: reconcileObservation(ctx, mergeOp, mergedIntent) })
  const mergeRunning = transition(mergeReady, 'start-operation', { id: mergeOp.id })
  ctx.prs = [{ ...pr, state: 'closed', merged: true, merge_commit_sha: sha }]
  const landed = transition(mergeRunning, 'reconcile', { id: mergeOp.id, observation: reconcileObservation(ctx, mergeOp, mergeRunning) })
  assert.equal(landed.issues[issue].stage, { test: 'CANDIDATE_QA', prod: 'PROD_READY', main: 'MAIN_SYNCED' }[target])
  ctx.ci = 'failure'
  assert.throws(() => native.promotionPRIntent(ctx, state, input), /CI not successful/i)
  assert.throws(() => native.ciObservation(ctx, mergeOp.headSha), /CI not successful/i)
})
// Role question execute against a fake orca executable: synthetic chat identity and tokens, temporary state dirs only.
const FAKE_BOT_TOKEN = 'fake.bot.tools.token.v1', FAKE_GH_TOKEN = 'fake.gh.token.v1', UNKNOWN_TOKEN = `sk-${'AbCd1234'.repeat(4)}`
const REQUEST_ID = '0c5b2a9e-6d41-4f7a-9b3e-2f8d1c7a4e60'
const fakeOrcaDir = mkdtempSync(path.join(os.tmpdir(), 'loop-fake-orca-'))
const fakeOrca = path.join(fakeOrcaDir, 'orca.mjs')
writeFileSync(fakeOrca, `import fs from 'node:fs'
const [scenario, record, ...args] = process.argv.slice(2)
const body = args[args.indexOf('--body-file') + 1]
fs.writeFileSync(record, JSON.stringify({ args, body, text: fs.readFileSync(body, 'utf8'), orcaEnv: Object.keys(process.env).filter(n => n.startsWith('ORCA_')).sort(), identity: process.env.ORCA_AGENT_SESSION_ID === 'close' && process.env.ORCA_BOT_TOOLS_TOKEN === ${JSON.stringify(FAKE_BOT_TOKEN)} }))
const token = process.env.ORCA_BOT_TOOLS_TOKEN
const refuse = error => { process.stdout.write(JSON.stringify({ ok: false, error })); process.exitCode = 1 }
if (scenario === 'ok') process.stdout.write(JSON.stringify({ ok: true, result: { messageId: 'msg_fake_question' } }))
else if (scenario === 'refused') refuse({ code: 'session_caller_chat_not_declarable', message: 'Chat callers cannot declare their identity (session_caller_chat_not_declarable); token ' + token + '; gh ${FAKE_GH_TOKEN}; key ${UNKNOWN_TOKEN}; chat orca_session_id:92c76100-2f0c-43b3-bdac-d68b8aeb60f3; ' + 'x'.repeat(400), data: { orchestrationRequestId: '${REQUEST_ID}', effectsApplied: false } })
else if (scenario === 'odd-ids') refuse({ code: 'Not A Code ' + token, message: 'odd', data: { orchestrationRequestId: 'req-' + token, effectsApplied: 'false' } })
else if (scenario === 'garbage') process.stdout.write('not json ' + token)
else if (scenario === 'no-receipt') process.stdout.write(JSON.stringify({ ok: true, result: { messageId: 'sent-' + token } }))
else if (scenario === 'exit') { process.stderr.write('fatal ' + token); process.exitCode = 3 }
else if (scenario === 'hang') setTimeout(() => {}, 20000)
`)
process.on('exit', () => rmSync(fakeOrcaDir, { recursive: true, force: true }))
const runtimeCli = fileURLToPath(new URL('./loop/runtime.mjs', import.meta.url))
const assertNoSecrets = (...texts) => { for (const text of texts) for (const secret of [FAKE_BOT_TOKEN, FAKE_GH_TOKEN, UNKNOWN_TOKEN, UNKNOWN_TOKEN.slice(3, 15)]) assert.equal(text.includes(secret), false, 'synthetic token leaked into evidence or stderr') }
const questionTemps = () => readdirSync(os.tmpdir()).filter(name => name.startsWith('loop-question-')).sort()
function roleExecuteFixture() {
  let state = closeState()
  state = transition(state, 'claim', { ...claim, nativeIssue: reconcileObservation(nativeFixture(), claim, state) })
  const question = { id: 'question-execute', kind: 'role-question', role: 'close-dev', roundId: 'round-close', issue, attempt: 1, actor: 'leader', fromSessionId: 'close' }
  state = transition(state, 'intent', question)
  const dir = mkdtempSync(path.join(os.tmpdir(), 'loop-role-execute-'))
  writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state, null, 2) + '\n')
  const op = state.intents[question.id], bot = ROLE_BOTS['close-dev']
  const knobs = { delivered: false }
  const ctx = { cwd: dir, values: { GH_TOKEN: FAKE_GH_TOKEN },
    botList: () => [{ ...ROLE_BOTS.leader, paused: false }, { ...bot, paused: false }],
    botChats: name => name === ROLE_BOTS.leader.name ? [{ id: 'close', home: false, closed: false }] : knobs.delivered ? [{ id: 'execute-role-chat', home: false, closed: false }] : [],
    mailbox: id => id === 'execute-role-chat' && knobs.delivered ? [questionMail(op, 'execute-role-chat')] : [],
    gh: endpoint => { assert.equal(endpoint, `issues/${issue}`); return { number: issue, title: 'Fixture issue', state: 'open' } },
  }
  return { dir, op, ctx, knobs, env: { ORCA_AGENT_SESSION_ID: 'close', ORCA_BOT_TOOLS_TOKEN: FAKE_BOT_TOKEN }, record: path.join(dir, 'orca-call.json') }
}
// Mirrors runtime execute: reconcile the PREPARED intent to ABSENT with intact native reads, then hand over to the role executor.
function executeWith(f, scenario, { ctx = f.ctx, env = f.env, stale = false } = {}) {
  const state = read(f.dir)
  const observed = transaction(f.dir, state.revision, 'reconcile', { id: f.op.id, observation: reconcileObservation(f.ctx, state.intents[f.op.id], state) })
  // A second look moves the revision on, so start-operation meets a CAS conflict after preparation.
  if (stale) transaction(f.dir, observed.revision, 'reconcile', { id: f.op.id, observation: { ...observed.intents[f.op.id].observation, evidence: 'second native look' } })
  const realSpawnSync = childProcess.spawnSync, realError = console.error, stderr = [], before = questionTemps()
  childProcess.spawnSync = (command, args, options) => {
    if (command !== ORCA) return realSpawnSync(command, args, options)
    // Same argv, env and cwd as the runtime passes; only the 30 s limit is shortened for the hanging fake.
    const result = realSpawnSync(process.execPath, [fakeOrca, scenario, f.record, ...args], scenario === 'hang' ? { ...options, timeout: 1500 } : options)
    if (scenario === 'ok' && result.status === 0) f.knobs.delivered = true
    return result
  }
  syncBuiltinESMExports()
  console.error = (...items) => { stderr.push(items.join(' ')) }
  try {
    let value, error
    try { value = executeRoleQuestion(f.dir, ctx, observed, f.op, env) } catch (e) { error = e }
    return { value, error, stderr: stderr.join('\n'), leftover: questionTemps().filter(name => !before.includes(name)) }
  } finally {
    childProcess.spawnSync = realSpawnSync
    syncBuiltinESMExports()
    console.error = realError
  }
}
test('role question preparation failures leave the intent PREPARED, and the same intent then executes', () => {
  const f = roleExecuteFixture(), leader = ROLE_BOTS.leader, dev = ROLE_BOTS['close-dev'], realWrite = fs.writeFileSync
  const bodyWriteFails = (file, ...rest) => { if (typeof file === 'string' && file.endsWith('question.txt')) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); return realWrite(file, ...rest) }
  try {
    const cases = [
      ['send identity', { env: {} }, /leader chat shell/],
      ['role bot', { ctx: { ...f.ctx, botList: () => [{ ...leader, paused: false }, { ...dev, paused: true }] } }, /close-dev bot missing or paused/],
      ['leader chat', { ctx: { ...f.ctx, botChats: name => name === leader.name ? [{ id: 'close', home: false, closed: true }] : [] } }, /fresh, active bot chat/],
      ['GitHub issue read', { ctx: { ...f.ctx, gh: () => { throw new Error('Controlled command failed (gh exit 1); output suppressed') } } }, /gh exit 1/],
      ['body file', { writeFails: true }, /ENOSPC/],
      ['start-operation CAS', { stale: true }, /^CAS_CONFLICT/],
    ]
    for (const [step, options, reason] of cases) {
      if (options.writeFails) fs.writeFileSync = bodyWriteFails
      let run
      try { run = executeWith(f, 'ok', options) } finally { fs.writeFileSync = realWrite }
      assert.match(run.error?.message || '', reason, step)
      if (!options.stale) assert.match(run.error.message, /^Role question not sent; intent stays PREPARED/, step)
      const op = read(f.dir).intents[f.op.id]
      assert.deepEqual([op.status, op.startedAt, op.sendFailure], ['PREPARED', undefined, undefined], step)
      assert.deepEqual(run.leftover, [], `${step}: body file removed`)
      assert.equal(existsSync(f.record), false, `${step}: orca send never ran`)
    }
    const run = executeWith(f, 'ok')
    assert.equal(run.error, undefined)
    const done = read(f.dir).intents[f.op.id]
    assert.deepEqual([done.status, done.observation.chatId, done.observation.messageId, done.sendFailure], ['DONE', 'execute-role-chat', 'msg-q-execute-role-chat', undefined])
    const call = JSON.parse(readFileSync(f.record, 'utf8'))
    assert.deepEqual([call.identity, call.orcaEnv], [true, ['ORCA_AGENT_SESSION_ID', 'ORCA_BOT_TOOLS_TOKEN']])
    assert.ok(call.text.includes(f.op.marker) && call.text.includes('Fixture issue'))
    assert.deepEqual([existsSync(call.body), run.leftover, run.stderr], [false, [], ''])
  } finally { fs.writeFileSync = realWrite; rmSync(f.dir, { recursive: true, force: true }) }
})
test('refused role send stays UNKNOWN under the 30-minute rule and keeps redacted Orca error evidence', () => {
  const f = roleExecuteFixture()
  try {
    const run = executeWith(f, 'refused')
    assert.equal(run.error, undefined)
    const op = read(f.dir).intents[f.op.id], failure = op.sendFailure
    assert.equal(op.status, 'UNKNOWN')
    assert.deepEqual({ ...failure, durationMs: 0, orcaError: { ...failure.orcaError, message: '' } }, { stage: 'refused', exitCode: 1, signal: null, timedOut: false, durationMs: 0, orcaError: { code: 'session_caller_chat_not_declarable', message: '', orchestrationRequestId: REQUEST_ID, effectsApplied: false } })
    assert.ok(Number.isSafeInteger(failure.durationMs) && failure.durationMs >= 0)
    assert.equal([...failure.orcaError.message].length, 300)
    assert.match(failure.orcaError.message, /^Chat callers cannot declare their identity \(session_caller_chat_not_declarable\); token \[REDACTED\]; gh \[REDACTED\]; key \[REDACTED\]; chat orca_session_id:92c76100-2f0c-43b3-bdac-d68b8aeb60f3; x+$/)
    const printed = JSON.parse(run.stderr)
    assert.match(printed.warning, /UNKNOWN/)
    assert.deepEqual(printed.sendFailure, failure)
    assertNoSecrets(readFileSync(path.join(f.dir, 'state.json'), 'utf8'), run.stderr)
    const shown = JSON.parse(execFileSync(process.execPath, [runtimeCli, 'show', '--dir', f.dir], { encoding: 'utf8' }))
    assert.deepEqual(shown.intents[f.op.id].sendFailure, failure)
    // effectsApplied=false is evidence only: an ABSENT look inside the settle window keeps UNKNOWN, after it the attempt settles as before.
    const absent = since => ({ key: op.key, status: 'ABSENT', evidence: 'fixture mailbox', complete: true, since, observedAt: new Date().toISOString() })
    const early = transition(shown, 'reconcile', { id: op.id, observation: absent(new Date(Date.parse(op.startedAt) - 10 * 60 * 1000).toISOString()) })
    assert.deepEqual([early.intents[op.id].status, early.intents[op.id].sendFailure], ['UNKNOWN', failure])
    const aged = structuredClone(shown)
    aged.intents[op.id].startedAt = new Date(Date.now() - ROLE_SEND_SETTLE_MS - 1000).toISOString()
    const settled = transition(aged, 'reconcile', { id: op.id, observation: absent(new Date(Date.parse(aged.intents[op.id].startedAt) - 10 * 60 * 1000).toISOString()) })
    assert.deepEqual([settled.intents[op.id].status, settled.intents[op.id].sendFailure], ['ABSENT', failure])
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
test('role send failure evidence covers malformed IDs, non-JSON output, a missing receipt, non-zero exit and timeout without leaking tokens', () => {
  const expected = {
    'odd-ids': { stage: 'refused', exitCode: 1, signal: null, timedOut: false, orcaError: { message: 'odd' }, invalidFields: ['code', 'orchestrationRequestId', 'effectsApplied'] },
    garbage: { stage: 'output', exitCode: 0, signal: null, timedOut: false },
    'no-receipt': { stage: 'receipt', exitCode: 0, signal: null, timedOut: false },
    exit: { stage: 'exit', exitCode: 3, signal: null, timedOut: false },
    hang: { stage: 'process', exitCode: null, timedOut: true, spawnError: 'ETIMEDOUT' },
  }
  for (const [scenario, want] of Object.entries(expected)) {
    const f = roleExecuteFixture()
    try {
      const run = executeWith(f, scenario)
      assert.equal(run.error, undefined, scenario)
      const op = read(f.dir).intents[f.op.id], failure = { ...op.sendFailure }
      assert.equal(op.status, 'UNKNOWN', scenario)
      assert.ok(Number.isSafeInteger(failure.durationMs) && failure.durationMs >= (scenario === 'hang' ? 1000 : 0), scenario)
      delete failure.durationMs
      // The kill signal reported for a timed-out child differs by platform.
      if (scenario === 'hang') { assert.ok([null, 'SIGTERM'].includes(failure.signal), scenario); delete failure.signal }
      assert.deepEqual(failure, want, scenario)
      assert.deepEqual(JSON.parse(run.stderr).sendFailure, op.sendFailure, scenario)
      assertNoSecrets(readFileSync(path.join(f.dir, 'state.json'), 'utf8'), run.stderr)
      assert.deepEqual(run.leftover, [], scenario)
    } finally { rmSync(f.dir, { recursive: true, force: true }) }
  }
})
test('pre-evidence UNKNOWN and ABSENT role question intents still read and advance', () => {
  // Shaped as the previous runtime wrote it: no intent carries sendFailure.
  let state = transition(initial(config), 'trigger', trigger('legacy', 'Open'))
  const ask = (role, attempt) => ({ id: `question-legacy-${role}-${attempt}`, kind: 'role-question', role, attempt, roundId: 'round-legacy', actor: 'leader', fromSessionId: 'legacy' })
  const absent = (op, since = null) => ({ key: op.key, status: 'ABSENT', evidence: 'fixture mailbox', complete: true, since, observedAt: new Date().toISOString() })
  const windowOf = op => new Date(Date.parse(op.startedAt) - 10 * 60 * 1000).toISOString()
  for (const role of ['open-a', 'open-b']) {
    state = transition(state, 'intent', ask(role, 1))
    const op = state.intents[ask(role, 1).id]
    state = transition(transition(state, 'reconcile', { id: op.id, observation: absent(op) }), 'start-operation', { id: op.id })
    state = transition(state, 'reconcile', { id: op.id, observation: { key: op.key, status: 'UNKNOWN', evidence: 'Orca send result uncertain; reconcile role chat mailboxes' } })
    state.intents[op.id].startedAt = new Date(Date.now() - ROLE_SEND_SETTLE_MS - 1000).toISOString()
  }
  const a = state.intents[ask('open-a', 1).id], b = state.intents[ask('open-b', 1).id]
  state = transition(state, 'reconcile', { id: b.id, observation: absent(b, windowOf(b)) })
  assert.deepEqual([state.intents[a.id].status, state.intents[b.id].status], ['UNKNOWN', 'ABSENT'])
  assert.ok(Object.values(state.intents).every(op => !Object.hasOwn(op, 'sendFailure')))
  const dir = mkdtempSync(path.join(os.tmpdir(), 'loop-legacy-state-'))
  try {
    writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state, null, 2) + '\n')
    const shown = JSON.parse(execFileSync(process.execPath, [runtimeCli, 'show', '--dir', dir], { encoding: 'utf8' }))
    assert.deepEqual([shown.intents[a.id].status, shown.intents[b.id].status, shown.intents[a.id].observation.evidence], ['UNKNOWN', 'ABSENT', 'Orca send result uncertain; reconcile role chat mailboxes'])
    let next = transaction(dir, shown.revision, 'reconcile', { id: a.id, observation: absent(a, windowOf(a)) })
    assert.deepEqual([next.intents[a.id].status, Object.hasOwn(next.intents[a.id], 'sendFailure')], ['ABSENT', false])
    assert.throws(() => transaction(dir, next.revision, 'reconcile', { id: b.id, observation: absent(b, windowOf(b)) }), /terminal/)
    next = transaction(dir, next.revision, 'intent', ask('open-b', 2))
    assert.equal(read(dir).intents[ask('open-b', 2).id].status, 'PREPARED')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
test('send failure evidence is optional, strictly formatted and only attaches to an uncertain running role send', () => {
  const good = { stage: 'refused', exitCode: 1, signal: null, timedOut: false, durationMs: 512, orcaError: { code: 'session_caller_chat_not_declarable', message: 'refused', orchestrationRequestId: REQUEST_ID, effectsApplied: false } }
  assert.equal(validateSendFailure(good), good)
  const error = changes => ({ ...good, orcaError: { ...good.orcaError, ...changes } })
  for (const bad of [{ ...good, stdout: 'raw' }, { ...good, stage: 'later' }, { ...good, durationMs: -1 }, { ...good, signal: 'TERM' }, { ...good, spawnError: 'etimedout' }, { ...good, invalidFields: [] }, { ...good, invalidFields: ['stdout'] }, error({ code: 'Bad-Code' }), error({ code: ['session_caller_chat_not_declarable'] }), error({ orchestrationRequestId: 'req-1' }), error({ message: 'x'.repeat(301) }), error({ effectsApplied: 'false' }), error({ data: {} })])
    assert.throws(() => validateSendFailure(bad), /Invalid/)
  let state = transition(initial(config), 'trigger', trigger('guard', 'Open'))
  state = transition(state, 'intent', { id: 'question-guard', kind: 'role-question', role: 'open-a', attempt: 1, roundId: 'round-guard', actor: 'leader', fromSessionId: 'guard' })
  const op = state.intents['question-guard'], unknown = { key: op.key, status: 'UNKNOWN', evidence: 'fixture uncertain send' }
  const absent = { key: op.key, status: 'ABSENT', evidence: 'fixture mailbox', complete: true, since: null, observedAt: new Date().toISOString() }
  assert.throws(() => transition(state, 'reconcile', { id: op.id, observation: unknown, sendFailure: good }), /uncertain role question send/)
  state = transition(transition(state, 'reconcile', { id: op.id, observation: absent }), 'start-operation', { id: op.id })
  assert.throws(() => transition(state, 'reconcile', { id: op.id, observation: absent, sendFailure: good }), /uncertain role question send/)
  assert.throws(() => transition(state, 'reconcile', { id: op.id, observation: unknown, sendFailure: { ...good, stage: 'later' } }), /Invalid/)
  assert.deepEqual(transition(state, 'reconcile', { id: op.id, observation: unknown, sendFailure: good }).intents[op.id].sendFailure, good)
  assert.equal(Object.hasOwn(transition(state, 'reconcile', { id: op.id, observation: unknown }).intents[op.id], 'sendFailure'), false)
})
test('caller input cannot supply role send failure evidence', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'loop-send-evidence-input-'))
  try {
    const state = transition(initial(config), 'trigger', trigger('input', 'Open')), file = path.join(dir, 'input.json')
    writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state, null, 2) + '\n')
    writeFileSync(file, JSON.stringify({ id: 'question-input', sendFailure: { stage: 'exit', exitCode: 1, signal: null, timedOut: false, durationMs: 1 } }))
    await assert.rejects(() => main(['reconcile', '--dir', dir, '--input', file, '--expect', String(state.revision)]), /recorded only by execute/)
    assert.equal(read(dir).revision, state.revision)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
