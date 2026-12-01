#!/usr/bin/env node
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { initial, transition, transaction, operationGate } from './loop/state.mjs'
import { reconcileObservation, botAnswerReceipt, botTaskAssignment, verifyLeaderChat } from './loop/native.mjs'
import * as native from './loop/native.mjs'
import { gitHubWriteArgs } from './loop/env.mjs'
import { PROJECT, REPO, REPO_ID, ROLE_BOTS, AUTOMATIONS, REQUIRED_CHECKS, digest } from './loop/protocol.mjs'

const sha = 'a'.repeat(40), tree = 'b'.repeat(40), issue = 900001
const config = { project: PROJECT, repoId: REPO_ID, source: 'C:/Users/15146/Job Coding/dsh-paper-workbench', roles: ROLE_BOTS, automations: AUTOMATIONS }
const trigger = (id, type = 'Close', inventory = { issues: [], prs: [] }) => ({ type, eventId: id, roundId: `round-${id}`, runId: `run-${id}`, automationId: AUTOMATIONS[type], leaderSessionId: id, leaderObservation: { chatId: id, botId: ROLE_BOTS.leader.id, type, automationId: AUTOMATIONS[type], messageDigest: digest({ fixture: id }), marker: `orca-loop/launch/v1:${AUTOMATIONS[type]}:${type}` }, snapshot: { sha, tree, inventory } })
const closeState = () => transition(initial(config), 'trigger', trigger('close'))
const claim = { kind: 'claim', issue, roundId: 'round-close' }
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
    state = transition(state, 'reconcile', { id: question.id, observation: { key: state.intents[question.id].key, status: 'PRESENT', evidence: 'fixture:native-chat', botId: bot.id, chatId: `chat-${role}` } })
    const assignment = { protocolVersion: 1, role, roundId: 'round-open', runId: 'run-open', attempt: 1, taskId: question.id, dispatchId: question.id, workerId: bot.id, botId: bot.id, chatId: `chat-${role}`, testedSha: sha, testedTree: tree }
    state = transition(state, 'assign', assignment)
    const report = { ...assignment, verdict: 'PASS', checks: [{ name: 'native snapshot review', status: 'success', evidence: `fixture:${role}` }], evidence: [`fixture:report-${role}`], notRun: [], nextAction: 'leader merge', findings }
    const ctx = { botList: () => [{ ...bot, paused: false }], botChats: () => [{ id: report.chatId, home: false, closed: false, lastSaid: JSON.stringify(report) }] }
    const receipt = botAnswerReceipt(ctx, state, report)
    state = transition(state, 'report', { report, receipt })
  }
  return state
}
const finding = (fingerprint, title, evidence) => ({ fingerprint, title, evidence, relatedIssueNumbers: [] })
const create = { id: 'combined-issue', kind: 'issue-create', roundId: 'round-open', actor: 'leader' }
test('Open identical/overlapping findings merge once, preserving all evidence and native report provenance', () => {
  const a = finding('same', 'Same defect', ['fixture:a', { detail: 'A structured evidence' }]), b = finding('SAME', ' Same   defect ', ['fixture:b', 'fixture:a'])
  const state = openState([a], [b])
  const prepared = transition(state, 'intent', create), op = prepared.intents[create.id]
  operationGate(prepared, op)
  assert.equal(op.findings.length, 1)
  assert.deepEqual(op.findings[0].evidence, ['fixture:a', { detail: 'A structured evidence' }, 'fixture:b'])
  assert.deepEqual(op.findings[0].sources.map(s => s.finding), [a, b])
  assert.equal(op.sourceReports.length, 2)
  for (const source of op.sourceReports) {
    const persisted = prepared.reports[source.receipt.messageId]
    assert.deepEqual(source.report, persisted.report)
    assert.deepEqual(source.receipt, persisted.receipt)
    assert.equal(source.digest, persisted.digest)
    assert.ok(op.body.includes(source.receipt.messageId))
  }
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
  const ctx = { botList: () => [{ ...bot, paused: false }], botChats: () => [{ id, home: false, closed: false, lastAsked: launchMessage.text, lastSaid: '' }], chatHistory: () => history }
  const input = { type: 'Close', automationId: AUTOMATIONS.Close, leaderSessionId: id }
  const observed = native.leaderLaunch(ctx, state, input)
  assert.equal(observed.eventId, id); assert.equal(observed.roundId, `round-${id}`); assert.equal(observed.runId, `run-${id}`)
  const active = transition(state, 'trigger', { ...observed, snapshot: { sha, tree, inventory: { issues: [], prs: [] } } })
  assert.equal(active.rounds[observed.roundId].leaderObservation.messageDigest, digest(launchMessage))
  const resumeCtx = { ...ctx, chatHistory: () => { throw new Error('bound round must not re-read initial history') } }
  assert.equal(native.leaderLaunch(resumeCtx, active, input).leaderObservation.messageDigest, digest(launchMessage))
  for (const changed of [{ limited: true }, { state: 'idle' }, { entries: [launchMessage, { kind: 'message', role: 'assistant', text: 'old final answer' }, { kind: 'message', role: 'user', text: 'second round' }] }, { entries: [{ ...launchMessage, text: 'old question without this automation marker' }] }]) {
    assert.throws(() => native.leaderLaunch({ ...ctx, chatHistory: () => ({ ...history, ...changed }) }, state, input), /fresh|prior|launch|incomplete/i)
  }
  assert.throws(() => native.leaderLaunch({ ...ctx, botChats: () => [{ id, home: false, closed: false, lastAsked: 'old question', lastSaid: 'old completed response' }] }, state, input), /prior|launch/i)
  assert.throws(() => native.leaderLaunch({ ...ctx, chatHistory: undefined }, state, input), /history unavailable/i)
})
test('closed native role chat consumes only its question attempt and permits exact fresh retry assignment', () => {
  let state = transition(initial(config), 'trigger', trigger('retry', 'Open'))
  const role = 'open-a', bot = config.roles[role]
  const question = { id: 'question-expired', kind: 'role-question', role, attempt: 1, roundId: 'round-retry', actor: 'leader', fromSessionId: 'retry' }
  state = transition(state, 'intent', question)
  const op = state.intents[question.id]
  const ctx = { botList: () => [{ ...bot, paused: false }], botChats: () => [{ id: 'expired-chat', home: false, closed: true, lastAsked: op.marker }] }
  const initialActive = { ...ctx, botChats: () => [{ id: 'expired-chat', home: false, closed: false, lastAsked: op.marker }] }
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
  const live = { ...ctx, botChats: () => [{ id: 'fresh-chat', home: false, closed: false, lastAsked: next.marker }] }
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
  assert.ok(createArgs.at(-1).endsWith(op.marker))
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
