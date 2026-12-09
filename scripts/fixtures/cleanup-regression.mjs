// Real temporary Git repositories; only the external Orca process / faulting command is controlled.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { test, mock } from 'node:test'
import { runCleanup } from '../loop/cleanup.mjs'
import { acquireSession, emptyState, readState, saveCheckpoint } from '../loop/v4.mjs'
import { REPO_ID, ROLE_BOTS } from '../loop/protocol.mjs'
import { LIBRARY } from '../loop/env.mjs'

const spawn = childProcess.spawnSync
function fixture(transform = value => value) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-107-')))
  const repo = path.join(root, 'repo'), remote = path.join(root, 'origin.git'), dir = path.join(root, 'loop')
  fs.mkdirSync(repo); fs.mkdirSync(dir)
  const git = (cwd, ...args) => {
    const r = spawn('git', ['-c', 'http.sslBackend=openssl', ...args], { cwd, encoding: 'utf8', windowsHide: true })
    assert.equal(r.status, 0, r.stderr); return r.stdout.trim()
  }
  git(root, 'init', '--bare', remote)
  git(repo, 'init', '--initial-branch=dev'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.invalid')
  git(repo, 'config', 'core.autocrlf', 'false')
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\n.loop-checkpoint.json\n')
  fs.writeFileSync(path.join(repo, 'source.txt'), 'base\n')
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base'); git(repo, 'remote', 'add', 'origin', remote); git(repo, 'push', '-u', 'origin', 'dev')
  const wt = path.join(root, 'qa'), branch = 'agent/qa-107'
  git(repo, 'worktree', 'add', '-b', branch, wt, 'dev')
  const state = emptyState()
  state.claims['107'] = { issue: 107, worktree: wt, branch, status: 'DONE' }
  state.checkpoints.qa = { issue: 107, role: 'close-qa', worktree: wt, branch, sha: git(wt, 'rev-parse', 'HEAD'), stage: 'DONE' }
  const registered = new Set([repo, wt])
  let fault = '', active = false, unknown = false, queryFailure = false, badMapping = false, lateActive = false, snapshots = 0, removed = false
  let prPages = [[]], prFailure = false, latePr = false, prQueries = 0
  let nativeBots = [], nativeChats = []
  let nativeCaller = { target: { kind: 'local' }, caller: { live: true, orcaSessionId: 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' } }
  const created = Math.max(fs.statSync(wt).birthtimeMs, fs.statSync(wt).mtimeMs)
  let now = created + 31 * 60 * 1000
  const clock = mock.method(Date, 'now', () => now)
  const readFile = fs.readFileSync
  const library = mock.method(fs, 'readFileSync', (file, ...args) => file === LIBRARY
    ? JSON.stringify({ env: [{ name: 'GH_TOKEN', value: 'fixture-only-not-a-credential' }] })
    : readFile(file, ...args))
  const result = (status, stdout = '', stderr = '') => ({ status, stdout, stderr })
  const snapshot = () => ({ ok: true, result: { truncated: false, hostScope: { omittedHostIds: [] }, worktrees: [
    ...[...registered].map(p => ({ repoId: REPO_ID, hostId: 'local', path: p, agents: [], status: 'inactive', terminalVerdict: 'none' })),
    ...(active || unknown ? [{ botHome: true, bot: 'close-qa', path: path.join(root, 'bot-home'), agents: [{ orcaSessionId: 'qa-chat', state: unknown ? 'unknown' : 'working' }] }] : []),
  ] } })
  const patch = mock.method(childProcess, 'spawnSync', (cmd, args, options) => {
    if (cmd === 'gh') {
      assert.deepEqual(args, ['api', 'repos/qianxi-00/dsh-paper-workbench/pulls?state=open&per_page=100', '--paginate', '--slurp'])
      if (prFailure) return result(1, '', 'GitHub unavailable')
      const pages = latePr && ++prQueries > 1 ? [[{ state: 'open', head: { ref: branch, sha: state.checkpoints.qa.sha } }]] : prPages
      return result(0, JSON.stringify(pages))
    }
    if (String(cmd).toLowerCase().includes('orca')) {
      if (args[0] === 'status') return result(0, JSON.stringify({ ok: true, result: nativeCaller }))
      if (args[0] === 'bot' && args[1] === 'list') return result(0, JSON.stringify({ ok: true, result: { bots: nativeBots, unreachable: [] } }))
      if (args[0] === 'bot' && args[1] === 'chats') return result(0, JSON.stringify({ ok: true, result: { bot: args[3], chats: nativeChats } }))
      if (args[0] === 'worktree' && args[1] === 'show') {
        const id = args[3].slice(3)
        return result(0, JSON.stringify({ ok: true, result: { worktree: { id, repoId: REPO_ID, hostId: 'local', path: repo,
          parentWorktreeId: null, workspaceLineage: args[3].includes('legacy-proof') ? null : undefined, parent: null } } }))
      }
      if (args.includes('worker-list')) return result(0, JSON.stringify({ ok: true, result: { workers: [] } }))
      if (args[0] === 'worktree' && args[1] === 'ps') {
        if (queryFailure) return result(1, '', 'runtime unavailable')
        if (lateActive && ++snapshots > 1) active = true
        return result(0, JSON.stringify(transform(snapshot())))
      }
      if (args[0] === 'worktree' && ['remove', 'rm'].includes(args[1])) {
        const target = args.find(a => a.includes('::'))?.split('::')[1]
        assert.equal(path.resolve(target), path.resolve(wt), 'Orca mutation must remain in fixture')
        if (fault === 'unregister') return result(1, '', 'unregister failed')
        if (fault === 'partial') {
          git(repo, 'worktree', 'remove', wt); registered.delete(wt)
          fs.mkdirSync(wt); fs.writeFileSync(path.join(wt, 'leftover.txt'), 'permission denied residue')
          return result(1, '', 'Permission denied')
        }
        const r = spawn('git', ['-c', 'http.sslBackend=openssl', 'worktree', 'remove', wt], { cwd: repo, encoding: 'utf8' })
        if (r.status === 0) { registered.delete(wt); removed = true }
        return r
      }
      throw new Error(`Unexpected Orca command: ${args.join(' ')}`)
    }
    if (cmd === 'git') {
      assert.ok(fs.realpathSync.native(options.cwd).startsWith(root + path.sep), 'Git must stay in temporary repository')
      assert.ok(!args.some(a => ['--force', '-D', '-f'].includes(a)), 'no forced removal')
      if (fault === 'permission' && args.includes('remove')) return result(1, '', 'Permission denied')
      if (fault === 'post-inspect' && removed && args.includes('list')) return result(1, '', 'Git inspection unavailable')
      if (fault === 'local-branch' && args.includes('branch') && args.includes('-d')) return result(1, '', 'local branch deletion failed')
    }
    return spawn(cmd, args, options)
  })
  syncBuiltinESMExports()
  const write = () => fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state))
  const run = (apply, deleteRemote = false) => { write(); return runCleanup({ repoRoot: repo, dir, apply, deleteRemote }) }
  const remains = () => {
    assert.ok(fs.existsSync(path.join(wt, '.git')), '.git must remain')
    assert.ok(git(repo, 'worktree', 'list', '--porcelain').includes(wt.replaceAll('\\', '/')), 'Git registration must remain')
    assert.ok(registered.has(wt), 'Orca registration must remain')
  }
  return { root, repo, wt, dir, branch, state, git, registered, run, remains,
    set(options) {
      ({ fault = fault, active = active, unknown = unknown, queryFailure = queryFailure, badMapping = badMapping, lateActive = lateActive, prPages = prPages, prFailure = prFailure, latePr = latePr, nativeBots = nativeBots, nativeChats = nativeChats, nativeCaller = nativeCaller } = options)
      if ('ageMs' in options) now = created + options.ageMs
    },
    guard() { state.activeSessions.guard = { role: 'close-qa', sessionId: 'guard', worktree: badMapping ? null : wt } },
    detached() {
      git(wt, 'checkout', '--detach')
      state.checkpoints.qa = { ...state.checkpoints.qa, worktree: wt, branch, sha: git(wt, 'rev-parse', 'HEAD'), stage: 'DONE' }
    },
    close() { patch.mock.restore(); library.mock.restore(); clock.mock.restore(); syncBuiltinESMExports(); assert.ok(root.startsWith(fs.realpathSync.native(os.tmpdir()) + path.sep)); fs.rmSync(root, { recursive: true, force: true }) },
  }
}

function nativeFixture(mode = '', role = 'leader') {
  const nativeId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const bot = ROLE_BOTS[role]
  const binding = { version: 1, sessionId: nativeId, botId: bot.id, botName: bot.name, hostId: 'local', repoId: REPO_ID, workspaceId: `folder:${bot.name}` }
  let snapshots = 0
  const f = fixture(snapshot => {
    snapshots++
    snapshot.result.hostScope.hostIds = ['local']
    snapshot.result.worktrees.forEach(row => { row.bot = null; row.worktreeId = `${REPO_ID}::${row.path}` })
    const home = { botHome: true, bot: bot.name, repoId: 'folder-workspace', hostId: 'local', worktreeId: binding.workspaceId,
      path: path.join(f.root, bot.name), status: 'working', terminalVerdict: 'none',
      agents: [{ orcaSessionId: nativeId, state: 'working', agentType: 'codex' }] }
    snapshot.result.worktrees.push(home)
    if (mode === 'missing-host') delete home.hostId
    if (mode === 'missing-home-path') delete home.path
    if (mode === 'cross-repo') { home.botHome = false; home.repoId = 'other-repo' }
    if (mode === 'missing-owner') delete snapshot.result.worktrees[0].bot
    if (mode === 'lost-session') home.agents[0].orcaSessionId = 'unknown-chat'
    if (mode === 'unknown-agent') home.agents.push({ state: 'unknown' })
    if (mode === 'omitted-host') snapshot.result.hostScope.omittedHostIds.push('paired')
    if (mode === 'idle-home') { home.status = 'inactive'; home.agents[0].state = 'done' }
    if (mode === 'same-bot') for (const row of snapshot.result.worktrees.filter(row => row.path === f.wt || path.basename(row.path) === 'second')) row.bot = bot.name
    return snapshot
  })
  f.set({ nativeBots: [{ id: mode === 'wrong-bot-id' ? 'unknown-bot' : bot.id, name: bot.name, linked: [] }],
    nativeChats: mode === 'no-membership' ? [] : [nativeId, 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee'].map(id => ({ id, closed: false, self: id === nativeId })) })
  f.state.activeSessions.guard = { sessionId: 'guard', role: mode === 'forged-role' ? 'unknown-role' : role, roundId: 'native-round', worktree: null, nativeBinding: binding }
  return { ...f, binding, nativeId }
}

test('expired guard with unknown activity still protects cleanup workspaces and refs', () => {
  const f = fixture()
  try {
    f.guard()
    Object.assign(f.state.activeSessions.guard, { roundId: 'old', startedAt: '2000-01-01T00:00:00Z', expiresAt: '2000-01-01T01:00:00Z' })
    const result = f.run(true, true)
    assert.equal(result.plan.removeWorktrees.length, 0)
    assert.equal(result.plan.removeLocalBranches.length, 0)
    assert.equal(result.plan.removeRemoteBranches.length, 0)
    f.remains()
  } finally { f.close() }
})

for (const mode of ['missing-host', 'missing-home-path', 'cross-repo', 'missing-owner', 'lost-session', 'unknown-agent', 'omitted-host', 'wrong-bot-id', 'no-membership', 'forged-role', 'same-bot']) {
  test(`cleanup #134 native: ${mode} withholds deletion authority`, () => {
    const f = nativeFixture(mode)
    try { assert.deepEqual(f.run(true).plan.removeWorktrees, []); f.remains() }
    finally { f.close() }
  })
}

test('cleanup #134 native: consistent membership and caller fields cannot authorize a fabricated guard binding', () => {
  const f = nativeFixture('idle-home')
  try {
    f.state.activeSessions.guard.worktree = f.repo
    const r = f.run(true, true)
    assert.deepEqual(r.plan.removeWorktrees, [])
    assert.ok(r.plan.safetyIssues.some(reason => /native caller ownership unverified/.test(reason)))
    assert.deepEqual(r.executed.removedLocalBranches, [])
    assert.deepEqual(r.executed.removedRemoteBranches, [])
    f.remains()
  } finally { f.close() }
})

test('cleanup #134 native: null guard fails closed with a readable diagnostic', () => {
  const f = fixture()
  try {
    f.state.activeSessions.guard = null
    const r = f.run(true)
    assert.deepEqual(r.plan.removeWorktrees, [])
    assert.ok(r.plan.safetyIssues.some(reason => /identity\/role unknown/.test(reason)))
    f.remains()
  } finally { f.close() }
})

test('cleanup #134 native: guard binding cannot borrow another native chat and leaves state untouched', () => {
  const f = nativeFixture()
  try {
    delete f.state.activeSessions.guard.nativeBinding
    f.run(false)
    f.set({ nativeChats: [{ id: f.nativeId, closed: false, self: false }] })
    const before = fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8')
    assert.throws(() => acquireSession(f.dir, { sessionId: 'guard', role: 'leader', roundId: 'native-round', nativeSessionId: f.nativeId }), /authentication/)
    assert.equal(fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8'), before)
  } finally { f.close() }
})

for (const [mode, nativeCaller] of [
  ['missing', { target: { kind: 'local' } }],
  ['ended', { target: { kind: 'local' }, caller: { live: false, orcaSessionId: 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' } }],
  ['borrowed', { target: { kind: 'local' }, caller: { live: true, orcaSessionId: 'orca_session_id:bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee' } }],
  ['remote', { target: { kind: 'remote' }, caller: { live: true, orcaSessionId: 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' } }],
]) {
  test(`cleanup #134 native: ${mode} host caller refuses even self membership and preserves state`, () => {
    const f = nativeFixture()
    try {
      delete f.state.activeSessions.guard.nativeBinding
      f.run(false)
      f.set({ nativeCaller })
      const before = fs.readFileSync(path.join(f.dir, 'state.json'))
      assert.throws(() => acquireSession(f.dir, { sessionId: 'guard', role: 'leader', roundId: 'native-round', nativeSessionId: f.nativeId }), /authentication/)
      assert.deepEqual(fs.readFileSync(path.join(f.dir, 'state.json')), before)
    } finally { f.close() }
  })
}

test('cleanup #134 native: every workspace owned by the active Bot is protected', () => {
  const f = nativeFixture('same-bot')
  try {
    const second = path.join(f.root, 'second')
    f.git(f.repo, 'worktree', 'add', '-b', 'agent/second', second, 'dev')
    f.registered.add(second)
    const r = f.run(false)
    assert.deepEqual(r.plan.removeWorktrees, [])
    assert.ok(r.plan.skippedActive.some(w => path.resolve(w.path) === second))
    f.remains()
  } finally { f.close() }
})

test('cleanup #134 residual: absent age proof preserves a clean merged workspace', () => {
  const f = fixture()
  const realStat = fs.statSync
  const stat = mock.method(fs, 'statSync', (file, ...args) => {
    if (path.resolve(file) === f.wt) throw new Error('stat unavailable')
    return realStat(file, ...args)
  })
  try { assert.deepEqual(f.run(true).plan.removeWorktrees, []); f.remains() }
  finally { stat.mock.restore(); f.close() }
})

test('cleanup #134 residual: an unknown creation timestamp cannot inherit an old modification time', () => {
  const f = fixture()
  const realStat = fs.statSync
  const stat = mock.method(fs, 'statSync', (file, ...args) => {
    const value = realStat(file, ...args)
    return path.resolve(file) === f.wt ? { ...value, birthtimeMs: 0 } : value
  })
  try { assert.deepEqual(f.run(true).plan.removeWorktrees, []); f.remains() }
  finally { stat.mock.restore(); f.close() }
})

test('cleanup #134 residual: a checkpoint with the same branch and unknown path is not record-free', () => {
  const f = fixture()
  try {
    f.state.claims = {}; f.state.checkpoints.qa.worktree = null
    assert.deepEqual(f.run(true).plan.removeWorktrees, [])
    f.remains()
  } finally { f.close() }
})

test('cleanup #134 residual: local branch removal failure stops subsequent remote deletion', () => {
  const f = fixture()
  try {
    f.git(f.repo, 'push', 'origin', f.branch)
    f.set({ fault: 'local-branch' })
    const r = f.run(true, true)
    assert.equal(r.executed.removedWorktrees.length, 1)
    assert.match(r.executed.errors.join(' '), /local branch deletion failed/)
    assert.deepEqual(r.executed.removedRemoteBranches, [])
    assert.ok(f.git(f.repo, 'ls-remote', '--heads', 'origin', f.branch).includes('refs/heads/' + f.branch))
  } finally { f.close() }
})

test('cleanup #134 residual: a clean merged workspace younger than 30 minutes stays intact', () => {
  const f = fixture()
  try {
    f.set({ ageMs: 30 * 60 * 1000 - 1 })
    const r = f.run(true, true)
    assert.deepEqual(r.plan.removeWorktrees, [])
    assert.deepEqual(r.executed.removedLocalBranches, [])
    f.remains()
  } finally { f.close() }
})

test('cleanup #134 residual: 30-minute record-free merged QA can be planned and reclaimed', () => {
  const f = fixture()
  try {
    f.state.claims = {}; f.state.checkpoints = {}
    f.set({ ageMs: 30 * 60 * 1000 })
    assert.deepEqual(f.run(false).plan.removeWorktrees.map(w => path.resolve(w.path)), [f.wt])
    f.remains()
    const r = f.run(true)
    assert.deepEqual(r.executed.errors, [])
    assert.deepEqual(r.executed.removedWorktrees.map(p => path.resolve(p)), [f.wt])
    assert.equal(fs.existsSync(f.wt), false)
  } finally { f.close() }
})

for (const branch of ['agent/qa107', 'agent/qa-107', 'agent/qa107-independent', 'agent/qa-107-independent', 'agent/qa0107-independent', 'agent/qa-0107-independent']) {
  for (const mode of ['ACTIVE without checkpoint', 'DONE without checkpoint', 'complete terminal evidence', 'no task records']) {
    test(`cleanup #134 rework2: ${branch} ${mode}`, () => {
      const f = fixture()
      try {
        f.git(f.wt, 'branch', '-m', branch)
        const devBranch = 'agent/issue-107'
        f.git(f.repo, 'branch', devBranch, 'dev')
        f.state.claims['107'] = { issue: 107, worktree: f.repo, branch: devBranch, status: mode.startsWith('ACTIVE') ? 'ACTIVE' : 'DONE' }
        f.state.checkpoints.qa.branch = branch
        if (mode !== 'complete terminal evidence') f.state.checkpoints = {}
        if (mode === 'no task records') f.state.claims = {}
        const r = f.run(true)
        assert.deepEqual(r.executed.errors, [])
        if (mode.endsWith('without checkpoint')) {
          assert.deepEqual(r.plan.removeWorktrees, [], 'a known issue cannot inherit record-free cleanup authority')
          assert.deepEqual(r.executed.removedWorktrees, [])
          assert.ok(!r.executed.removedLocalBranches.includes(branch))
          f.remains()
        } else {
          assert.deepEqual(r.plan.removeWorktrees.map(w => path.resolve(w.path)), [f.wt])
          assert.deepEqual(r.executed.removedWorktrees.map(p => path.resolve(p)), [f.wt])
          assert.equal(fs.existsSync(f.wt), false)
          assert.equal(f.registered.has(f.wt), false)
          if (mode === 'complete terminal evidence') assert.ok(r.executed.removedLocalBranches.includes(branch))
        }
      } finally { f.close() }
    })
  }
}

test('cleanup #134 residual: an open PR on a later page protects worktree and both refs', () => {
  const f = fixture()
  try {
    f.git(f.repo, 'push', 'origin', f.branch)
    f.set({ prPages: [[{ state: 'open', head: { ref: 'agent/unrelated', sha: 'a'.repeat(40) } }], [{ state: 'open', head: { ref: f.branch, sha: f.state.checkpoints.qa.sha } }]] })
    const r = f.run(true, true)
    assert.deepEqual(r.plan.removeWorktrees, [])
    assert.deepEqual(r.executed.removedLocalBranches, [])
    assert.deepEqual(r.executed.removedRemoteBranches, [])
    f.remains()
  } finally { f.close() }
})

for (const mode of ['failure', 'malformed', 'unknown-head']) {
  test(`cleanup #134 residual: ${mode} open PR lookup preserves all deletion candidates`, () => {
    const f = fixture()
    try {
      f.set(mode === 'failure' ? { prFailure: true } : { prPages: mode === 'malformed' ? { pullRequests: [] } : [[{ state: 'open', head: null }]] })
      const r = f.run(true, true)
      assert.deepEqual(r.plan.removeWorktrees, [])
      assert.ok(r.plan.safetyIssues.some(reason => /pull request/i.test(reason)))
      assert.deepEqual(r.executed.removedLocalBranches, [])
      f.remains()
    } finally { f.close() }
  })
}

test('cleanup #134 residual: a PR opened after planning stops apply before any removal', () => {
  const f = fixture()
  try {
    f.set({ latePr: true })
    const r = f.run(true, true)
    assert.equal(r.plan.removeWorktrees.length, 1, 'initial snapshot was eligible')
    assert.deepEqual(r.executed.removedWorktrees, [])
    assert.match(r.executed.errors.join(' '), /eligibility changed/)
    f.remains()
  } finally { f.close() }
})

function independentQa(f, detached = false) {
  const devBranch = 'agent/issue-107'
  f.git(f.repo, 'branch', devBranch)
  f.git(f.repo, 'push', 'origin', devBranch, f.branch)
  f.state.claims['107'] = { issue: 107, worktree: f.repo, branch: devBranch, status: 'DONE' }
  if (detached) f.detached()
  fs.writeFileSync(path.join(f.dir, 'state.json'), JSON.stringify(f.state))
  saveCheckpoint(f.dir, { ...f.state.checkpoints.qa, key: 'qa', summary: 'Terminal independent QA evidence', nextStep: 'Leader verifies merge and inactivity' })
  Object.assign(f.state, readState(f.dir))
  assert.equal(f.state.claims['107'].branch, devBranch, 'QA checkpoint must preserve development association')
  return devBranch
}

for (const mode of ['IN_PROGRESS', 'ready-for-qa', 'sha', 'issue', 'role', 'path', 'branch']) {
  test(`cleanup #134 rework F1: orphan QA rejects conflicting ${mode} evidence in plan and apply`, () => {
    const f = fixture()
    try {
      const dev = independentQa(f)
      f.state.claims['108'] = { ...f.state.claims['107'], issue: 108 }
      const other = { ...f.state.checkpoints.qa }
      if (['IN_PROGRESS', 'ready-for-qa'].includes(mode)) other.stage = mode
      if (mode === 'sha') other.sha = '0'.repeat(40)
      if (mode === 'issue') other.issue = 108
      if (mode === 'role') other.role = 'leader'
      if (mode === 'path') other.worktree = path.join(f.root, 'other-qa')
      if (mode === 'branch') other.branch = dev
      f.state.checkpoints.other = other
      f.git(f.repo, 'worktree', 'remove', f.wt); f.registered.delete(f.wt)
      for (const apply of [false, true]) {
        const r = f.run(apply, true)
        for (const branch of [f.branch, dev]) {
          assert.ok(!r.plan.removeLocalBranches.includes(branch), 'all related evidence must authorize local deletion')
          assert.ok(!r.plan.removeRemoteBranches.includes(branch), 'all related evidence must authorize remote deletion')
          assert.ok(f.git(f.repo, 'show-ref', '--heads').includes('refs/heads/' + branch))
          assert.ok(f.git(f.repo, 'ls-remote', '--heads', 'origin', branch).includes('refs/heads/' + branch))
        }
        assert.deepEqual(r.executed.errors, [])
      }
    } finally { f.close() }
  })
}

for (const orphan of [false, true]) {
  test(`cleanup #134 rework F2: inconsistent claim retains every known QA/development reference (orphan=${orphan})`, () => {
    const f = fixture()
    try {
      const dev = independentQa(f), other = 'agent/issue-108'
      f.git(f.repo, 'branch', other); f.git(f.repo, 'push', 'origin', other)
      f.state.claims['107'].issue = 108
      f.state.claims['108'] = { ...f.state.claims['107'], branch: other, issue: 109 }
      f.state.checkpoints.other = { ...f.state.checkpoints.qa, branch: other, issue: 108, stage: 'IN_PROGRESS' }
      if (orphan) { f.git(f.repo, 'worktree', 'remove', f.wt); f.registered.delete(f.wt) }
      for (const apply of [false, true]) {
        const r = f.run(apply, true)
        assert.deepEqual(r.plan.removeWorktrees, [])
        for (const branch of [f.branch, dev, other]) {
          assert.ok(!r.plan.removeLocalBranches.includes(branch), 'unknown identity cannot erase a known local reference')
          assert.ok(!r.plan.removeRemoteBranches.includes(branch), 'unknown identity cannot erase a known remote reference')
          assert.ok(f.git(f.repo, 'show-ref', '--heads').includes('refs/heads/' + branch))
          assert.ok(f.git(f.repo, 'ls-remote', '--heads', 'origin', branch).includes('refs/heads/' + branch))
        }
        if (!orphan) f.remains()
      }
    } finally { f.close() }
  })
}

test('cleanup #134 rework F2: orphan development branch cannot inherit DONE from a mismatched claim index', () => {
  const f = fixture()
  try {
    const dev = independentQa(f)
    f.git(f.repo, 'worktree', 'remove', f.wt); f.registered.delete(f.wt)
    f.state.checkpoints = {}; f.state.claims['107'].issue = 108
    const r = f.run(true, true)
    assert.ok(!r.plan.removeLocalBranches.includes(dev))
    assert.ok(!r.plan.removeRemoteBranches.includes(dev))
  } finally { f.close() }
})

for (const orphan of [false, true]) {
  test(`cleanup #134 rework F1/F2: fresh branch inspection rejects evidence changed after planning (orphan=${orphan})`, () => {
    let changed = false
    const f = fixture(snapshot => {
      if (!changed && !f.registered.has(f.wt)) {
        changed = true
        f.state.checkpoints.unfinished = { ...f.state.checkpoints.qa, stage: 'IN_PROGRESS' }
        f.state.claims['107'].issue = 108
        fs.writeFileSync(path.join(f.dir, 'state.json'), JSON.stringify(f.state))
      }
      return snapshot
    })
    try {
      const dev = independentQa(f)
      if (orphan) { f.git(f.repo, 'worktree', 'remove', f.wt); f.registered.delete(f.wt) }
      const r = f.run(true, true)
      assert.equal(changed, true)
      assert.ok(r.plan.removeLocalBranches.includes(f.branch), 'initial evidence was eligible')
      assert.deepEqual(r.executed.errors, [])
      for (const branch of [f.branch, dev]) {
        assert.ok(!r.executed.removedLocalBranches.includes(branch), 'fresh inspection must retain changed local evidence')
        assert.ok(!r.executed.removedRemoteBranches.includes(branch), 'fresh inspection must retain changed remote evidence')
        assert.ok(f.git(f.repo, 'show-ref', '--heads').includes('refs/heads/' + branch))
        assert.ok(f.git(f.repo, 'ls-remote', '--heads', 'origin', branch).includes('refs/heads/' + branch))
      }
    } finally { f.close() }
  })
}

test('cleanup #134 rework: matching terminal records allow safe orphan QA reclamation', () => {
  const f = fixture()
  try {
    independentQa(f)
    f.state.checkpoints.confirmation = { ...f.state.checkpoints.qa, stage: 'COMPLETED' }
    f.git(f.repo, 'worktree', 'remove', f.wt); f.registered.delete(f.wt)
    const preview = f.run(false, true)
    assert.ok(preview.plan.removeLocalBranches.includes(f.branch))
    assert.ok(preview.plan.removeRemoteBranches.includes(f.branch))
    const r = f.run(true, true)
    assert.deepEqual(r.executed.errors, [])
    assert.ok(r.executed.removedLocalBranches.includes(f.branch))
    assert.ok(r.executed.removedRemoteBranches.includes(f.branch))
    assert.equal(f.git(f.repo, 'ls-remote', '--heads', 'origin', f.branch), '')
  } finally { f.close() }
})

for (const detached of [false, true]) {
  test(`cleanup #134: independent terminal QA with exact merged HEAD is reclaimed (${detached ? 'detached' : 'attached'})`, () => {
    const f = fixture()
    try {
      independentQa(f, detached)
      const preview = f.run(false, true)
      assert.deepEqual(preview.plan.removeWorktrees.map(w => path.resolve(w.path)), [f.wt])
      f.remains()
      const r = f.run(true, true)
      assert.deepEqual(r.executed.errors, [])
      assert.deepEqual(r.executed.removedWorktrees.map(p => path.resolve(p)), [f.wt])
      assert.ok(r.executed.removedLocalBranches.includes(f.branch))
      assert.ok(r.executed.removedRemoteBranches.includes(f.branch))
      assert.equal(fs.existsSync(f.wt), false)
      assert.equal(f.registered.has(f.wt), false)
      assert.deepEqual(r.executed.worktreeResults[0].after, { directoryExists: false, gitFileExists: false, gitRegistered: false, orcaRegistered: false })
    } finally { f.close() }
  })
}

for (const mode of ['missing-checkpoint', 'unfinished', 'wrong-sha', 'wrong-role', 'missing-issue', 'wrong-issue', 'missing-claim', 'active-claim', 'unmerged-dev', 'wrong-branch', 'remote-drift', 'unmerged', 'dirty', 'untracked', 'guard', 'late-active', 'related-unfinished']) {
  test(`cleanup #134: independent QA preserves all associated branches on ${mode}`, () => {
    const f = fixture()
    try {
      const devBranch = independentQa(f)
      if (mode === 'missing-checkpoint') delete f.state.checkpoints.qa
      if (mode === 'unfinished') f.state.checkpoints.qa.stage = 'ready-for-qa'
      if (mode === 'wrong-sha') f.state.checkpoints.qa.sha = '0'.repeat(40)
      if (mode === 'wrong-role') f.state.checkpoints.qa.role = 'leader'
      if (mode === 'missing-issue') delete f.state.checkpoints.qa.issue
      if (mode === 'wrong-issue') f.state.checkpoints.qa.issue = 999
      if (mode === 'missing-claim') delete f.state.claims['107']
      if (mode === 'active-claim') f.state.claims['107'].status = 'ACTIVE'
      if (mode === 'wrong-branch') f.state.checkpoints.qa.branch = devBranch
      if (mode === 'dirty') fs.writeFileSync(path.join(f.wt, 'source.txt'), 'unsaved QA\n')
      if (mode === 'untracked') fs.writeFileSync(path.join(f.wt, 'notes.txt'), 'uncommitted user notes\n')
      if (mode === 'guard') f.guard()
      if (mode === 'late-active') f.set({ lateActive: true })
      if (mode === 'related-unfinished') f.state.checkpoints.other = { ...f.state.checkpoints.qa, branch: devBranch, stage: 'ready-for-qa' }
      if (mode === 'remote-drift') {
        fs.writeFileSync(path.join(f.repo, 'source.txt'), 'new merged revision\n'); f.git(f.repo, 'commit', '-am', 'new merged revision')
        f.git(f.repo, 'push', 'origin', 'dev', `HEAD:refs/heads/${f.branch}`)
      }
      if (mode === 'unmerged' || mode === 'unmerged-dev') {
        fs.writeFileSync(path.join(f.wt, 'source.txt'), 'unmerged QA\n'); f.git(f.wt, 'commit', '-am', 'unmerged')
        if (mode === 'unmerged') f.state.checkpoints.qa.sha = f.git(f.wt, 'rev-parse', 'HEAD')
        else { f.git(f.repo, 'update-ref', 'refs/heads/' + devBranch, f.git(f.wt, 'rev-parse', 'HEAD')); f.git(f.wt, 'reset', '--hard', 'origin/dev') }
      }
      const r = f.run(true, true)
      assert.deepEqual(r.executed.removedWorktrees, [])
      assert.ok(!r.executed.removedLocalBranches.includes(f.branch))
      assert.ok(!r.executed.removedRemoteBranches.includes(f.branch))
      if (!['missing-checkpoint', 'missing-issue', 'wrong-issue', 'missing-claim'].includes(mode)) {
        assert.ok(!r.executed.removedLocalBranches.includes(devBranch), 'retained QA protects its known development branch')
        assert.ok(!r.executed.removedRemoteBranches.includes(devBranch))
      }
      f.remains()
    } finally { f.close() }
  })
}

for (const bot of ['leader', 'open-a', 'open-b', 'close', 'close-qa', 'close-release']) {
  test(`cleanup #134: ${bot} botHome without proven execution mapping remains globally protected`, () => {
    const f = fixture(snapshot => {
      snapshot.result.worktrees.push({ botHome: true, bot, path: path.join(f.root, 'bot-home'), status: 'working', terminalVerdict: 'none', agents: [{ state: 'working' }] })
      return snapshot
    })
    try {
      const r = f.run(true)
      assert.deepEqual(r.plan.removeWorktrees, [])
      assert.match(r.plan.safetyIssues.join(' '), /Dedicated Bot/)
      f.remains()
    } finally { f.close() }
  })
}

test('cleanup #107: canonical cwd aliases stay contained and links outside the temporary root are rejected', () => {
  const f = fixture(), alias = f.root + '-alias', escape = path.join(f.root, 'escape')
  try {
    fs.writeFileSync(path.join(f.dir, 'state.json'), JSON.stringify(f.state))
    fs.symlinkSync(f.repo, alias, 'junction')
    const r = runCleanup({ repoRoot: alias, dir: f.dir, apply: false, deleteRemote: false })
    assert.deepEqual(r.plan.removeWorktrees.map(w => path.resolve(w.path)), [f.wt])
    fs.symlinkSync(os.tmpdir(), escape, 'junction')
    assert.throws(() => childProcess.spawnSync('git', ['status'], { cwd: escape }), /Git must stay in temporary repository/)
    f.remains()
  } finally {
    if (fs.existsSync(alias)) {
      assert.equal(fs.realpathSync.native(alias), fs.realpathSync.native(f.repo))
      fs.unlinkSync(alias)
    }
    if (fs.existsSync(escape)) fs.unlinkSync(escape)
    f.close()
  }
})

test('cleanup #107: apply rechecks activity and stops before deletion when a Bot starts after planning', () => {
  const f = fixture()
  try {
    f.set({ lateActive: true })
    const r = f.run(true)
    assert.equal(r.plan.removeWorktrees.length, 1)
    assert.deepEqual(r.executed.removedWorktrees, []); assert.ok(r.executed.errors.length); f.remains()
  } finally { f.close() }
})

test('cleanup #107: a path-mapped guard also protects the Loop branch of a detached QA', () => {
  const f = fixture()
  try {
    f.detached(); f.guard()
    const r = f.run(true)
    assert.deepEqual(r.executed.removedLocalBranches, [])
    assert.ok(f.git(f.repo, 'show-ref', '--heads').includes('refs/heads/agent/qa-107'))
    f.remains()
  } finally { f.close() }
})

for (const stage of ['ready-for-qa', 'DONE']) {
  test(`cleanup #107: active detached checkpoint branches survive ${stage} or stale completion identity locally and remotely`, () => {
    const f = fixture()
    try {
      f.detached(); f.guard()
      f.state.checkpoints.qa.stage = stage
      if (stage === 'DONE') f.state.checkpoints.qa.sha = '0'.repeat(40)
      const related = 'agent/qa-107-related'
      f.git(f.repo, 'branch', related)
      f.state.checkpoints.related = { worktree: f.wt, branch: related, stage: 'ready-for-qa' }
      f.state.claims.related = { worktree: f.wt, branch: related, status: 'DONE' }
      f.git(f.repo, 'push', 'origin', f.branch, related)
      for (const apply of [false, true]) {
        const r = f.run(apply, true)
        assert.deepEqual(r.plan.removeWorktrees, [])
        assert.deepEqual(r.plan.removeLocalBranches, [])
        assert.deepEqual(r.plan.removeRemoteBranches, [])
        assert.deepEqual(r.executed.removedLocalBranches, [])
        assert.deepEqual(r.executed.removedRemoteBranches, [])
        for (const branch of [f.branch, related]) {
          assert.ok(f.git(f.repo, 'show-ref', '--heads').includes('refs/heads/' + branch))
          assert.ok(f.git(f.repo, 'ls-remote', '--heads', 'origin', branch).includes('refs/heads/' + branch))
        }
        f.remains()
      }
    } finally { f.close() }
  })
}

test('cleanup #107: idle Orca row without path is unknown registration and blocks plan and apply', () => {
  const f = fixture(snapshot => { delete snapshot.result.worktrees[1].path; return snapshot })
  try {
    for (const apply of [false, true]) {
      const r = f.run(apply)
      assert.deepEqual(r.plan.removeWorktrees, [])
      assert.match(r.plan.safetyIssues.join(' '), /path.*mapping|mapping.*path/i)
      assert.deepEqual(r.executed.removedLocalBranches, [])
      f.remains()
    }
  } finally { f.close() }
})

test('cleanup #107: missing path in post-removal snapshot reports unknown Orca registration and stops branch cleanup', () => {
  let snapshots = 0
  const f = fixture(snapshot => {
    if (++snapshots >= 3) delete snapshot.result.worktrees[0].path
    return snapshot
  })
  try {
    const r = f.run(true)
    assert.deepEqual(r.executed.worktreeResults[0].after, { directoryExists: false, gitFileExists: false, gitRegistered: false, orcaRegistered: null })
    assert.equal(r.executed.worktreeResults[0].ok, false)
    assert.match(r.executed.errors.join(' '), /path.*mapping|mapping.*path/i)
    assert.deepEqual(r.executed.removedLocalBranches, [])
    assert.ok(f.git(f.repo, 'show-ref', '--heads').includes('refs/heads/' + f.branch))
  } finally { f.close() }
})

test('cleanup #107: Git permission failure preserves directory and registration and reports each remaining state', () => {
  const f = fixture()
  try {
    f.registered.delete(f.wt); f.set({ fault: 'permission' })
    const r = f.run(true), effect = r.executed.worktreeResults[0]
    assert.deepEqual(effect.after, { directoryExists: true, gitFileExists: true, gitRegistered: true, orcaRegistered: false })
    assert.match(r.executed.errors.join(' '), /Permission denied/)
    assert.equal(fs.readFileSync(path.join(f.wt, 'source.txt'), 'utf8'), 'base\n')
  } finally { f.close() }
})

test('cleanup #107: lost Git inspection after removal returns actual disk effects and unknown Git registration', () => {
  const f = fixture()
  try {
    f.set({ fault: 'post-inspect' })
    const r = f.run(true)
    assert.ok(r.executed.errors.length)
    assert.deepEqual(r.executed.worktreeResults[0].after, { directoryExists: false, gitFileExists: false, gitRegistered: null, orcaRegistered: false })
    assert.deepEqual(r.executed.removedLocalBranches, [])
  } finally { f.close() }
})

test('cleanup #107: active dedicated Bot chat and v4 guard protect detached unmerged QA in plan and apply', () => {
  const f = fixture()
  try {
    fs.writeFileSync(path.join(f.wt, 'source.txt'), 'QA commit\n'); f.git(f.wt, 'commit', '-am', 'unmerged QA')
    f.detached(); f.set({ active: true }); f.guard()
    for (const apply of [false, true]) {
      const r = f.run(apply)
      assert.deepEqual(r.plan.removeWorktrees, [], 'active detached QA must never be scheduled')
      assert.ok(r.plan.skippedActive.some(s => /guard|Bot|chat/i.test(s.reason)))
      f.remains()
    }
  } finally { f.close() }
})

for (const options of [{ active: true }, { unknown: true }, { queryFailure: true }, { active: true, badMapping: true }]) {
  test(`cleanup #107: preserve on uncertain Bot activity or mapping ${JSON.stringify(options)}`, () => {
    const f = fixture()
    try {
      f.set(options); if (options.badMapping) f.guard()
      const r = f.run(true)
      assert.deepEqual(r.plan.removeWorktrees, [])
      assert.ok(r.plan.skippedActive.some(s => s.reason.length > 10))
      assert.deepEqual(r.executed.removedLocalBranches, []); f.remains()
    } finally { f.close() }
  })
}

test('cleanup #107: idle detached unmerged HEAD and unfinished merged task stay protected; completed merged control removes', () => {
  for (const mode of ['unmerged', 'unfinished', 'done', 'non-loop']) {
    const f = fixture()
    try {
      if (mode === 'unmerged') { fs.writeFileSync(path.join(f.wt, 'source.txt'), 'ahead\n'); f.git(f.wt, 'commit', '-am', 'ahead') }
      f.detached()
      if (mode === 'unfinished') f.state.claims['107'].status = 'ACTIVE'
      if (mode === 'non-loop') { f.state.checkpoints.qa.branch = 'feat/human'; f.state.claims['107'].branch = 'feat/human' }
      const r = f.run(true)
      if (mode === 'done') {
        assert.deepEqual(r.executed.removedWorktrees.map(p => path.resolve(p)), [f.wt]); assert.equal(fs.existsSync(f.wt), false); assert.equal(f.registered.has(f.wt), false)
      } else { assert.deepEqual(r.plan.removeWorktrees, [], mode); f.remains() }
    } finally { f.close() }
  }
})

test('cleanup #107: stale origin/dev and advanced local dev cannot authorize unmerged HEAD', () => {
  const f = fixture()
  try {
    fs.writeFileSync(path.join(f.wt, 'source.txt'), 'unpublished\n'); f.git(f.wt, 'commit', '-am', 'unpublished')
    f.git(f.repo, 'merge', '--ff-only', f.branch)
    f.git(f.repo, 'update-ref', 'refs/remotes/origin/dev', f.git(f.wt, 'rev-parse', 'HEAD'))
    f.detached()
    assert.deepEqual(f.run(true).plan.removeWorktrees, []); f.remains()
  } finally { f.close() }
})

test('cleanup #107: tracked dirty source survives apply', () => {
  const f = fixture()
  try {
    fs.writeFileSync(path.join(f.wt, 'source.txt'), 'unsaved source\n')
    const r = f.run(true)
    assert.deepEqual(r.executed.removedWorktrees, []); f.remains()
    assert.equal(fs.readFileSync(path.join(f.wt, 'source.txt'), 'utf8'), 'unsaved source\n')
  } finally { f.close() }
})

for (const fault of ['unregister', 'partial']) {
  test(`cleanup #107: ${fault} failure reports actual disk/Git/Orca effects without fallback deletion`, () => {
    const f = fixture()
    try {
      f.set({ fault })
      const r = f.run(true)
      assert.ok(r.executed.errors.length > 0)
      const effect = r.executed.worktreeResults[0]
      assert.equal(effect.after.directoryExists, true)
      assert.equal(effect.after.gitFileExists, fault !== 'partial')
      assert.equal(effect.after.gitRegistered, fault !== 'partial')
      assert.equal(effect.after.orcaRegistered, fault !== 'partial')
      assert.deepEqual(r.executed.removedLocalBranches, [], 'partial failure must not trigger branch deletion')
      if (fault === 'unregister') f.remains()
    } finally { f.close() }
  })
}
