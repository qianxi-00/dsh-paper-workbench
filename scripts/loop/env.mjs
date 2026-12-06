import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { PROJECT, REPO, REPO_ID, AUTOMATIONS, CLAIM_ELIGIBILITY_QUERY, PROMOTION_PRS, need, gitHubBody } from './protocol.mjs'

export const LIBRARY = path.join(os.homedir(), '.config/magpie/library.json')
export const ORCA = 'C:/ProGramApp/Orca/resources/bin/orca.exe'
export const ENV_NAMES = ['ALL_PROXY', 'APIFOX_TOKEN', 'CLOUDFLARE_API_TOKEN', 'GH_TOKEN', 'GITEE_TOKEN', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'GITHUB_TOKEN', 'GITLAB_HOST', 'GITLAB_TOKEN', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'TENCENTCLOUD_SECRET_ID', 'TENCENTCLOUD_SECRET_KEY']
export function libraryEnv(library) {
  need(Array.isArray(library?.env), 'Unsupported magpie Library env shape')
  const values = Object.create(null)
  for (const item of library.env) {
    need(item && typeof item.name === 'string' && typeof item.value === 'string', 'Unsupported Library env entry shape')
    if (!ENV_NAMES.includes(item.name)) continue
    need(!Object.hasOwn(values, item.name), `Duplicate Library name: ${item.name}`)
    values[item.name] = item.value
  }
  return values
}
export function loadLibrary() {
  try { return libraryEnv(JSON.parse(fs.readFileSync(LIBRARY, 'utf8'))) } catch { throw new Error('Cannot read supported magpie Library env; values suppressed') }
}
export function diagnostics(values) { return Object.fromEntries(ENV_NAMES.map(name => [name, Boolean(values[name])])) }
export function childEnvironment(values, required = [], parent = process.env) {
  const env = {}
  // Never spread process.env. Provider auth and arbitrary command hooks stay in parent.
  const system = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'ProgramFiles', 'PROGRAMFILES(X86)']
  for (const key of system) if (typeof parent[key] === 'string') env[key] = parent[key]
  for (const name of ['ALL_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']) if (typeof values[name] === 'string' && values[name]) env[name] = values[name]
  for (const name of required) {
    if (name === 'GH_TOKEN') env.GH_TOKEN = values.GH_TOKEN || values.GITHUB_TOKEN || values.GITHUB_PERSONAL_ACCESS_TOKEN || ''
    else if (name !== 'RELEASE_TRUSTED_KEYS' && typeof values[name] === 'string' && values[name]) env[name] = values[name]
  }
  // The signer trust JSON is supplied only by the parent operator's managed role
  // configuration, never by magpie Library or candidate input.
  if (required.includes('RELEASE_TRUSTED_KEYS') && typeof parent.RELEASE_TRUSTED_KEYS === 'string' && parent.RELEASE_TRUSTED_KEYS) env.RELEASE_TRUSTED_KEYS = parent.RELEASE_TRUSTED_KEYS
  for (const name of required) need(Boolean(env[name]), `Missing required command credential: ${name}`)
  env.GH_PROMPT_DISABLED = '1'; env.GIT_TERMINAL_PROMPT = '0'
  return env
}
export function redact(text, values = {}) {
  let output = String(text)
  for (const value of Object.values(values).filter(v => typeof v === 'string' && v).sort((a, b) => b.length - a.length)) output = output.split(value).join('[REDACTED]')
  return output.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
}
function same(a, b) { return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() }
function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, env: childEnvironment({}), encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024, shell: false, windowsHide: true })
  need(result.status === 0, 'Cannot verify registered Git project identity')
  return result.stdout.trim()
}
export function validateProject(cwd, registration) {
  need(registration.project === PROJECT && registration.repoId === REPO_ID, 'Wrong registered project')
  // Native realpath expands Windows 8.3 short names so the comparison matches Git's long-form toplevel.
  const real = fs.realpathSync.native(cwd)
  const root = git(real, ['rev-parse', '--show-toplevel'])
  need(same(real, root), 'Command cwd must be registered worktree root')
  need(registration.registered?.some(w => w.repoId === REPO_ID && w.projectId === PROJECT && w.hostId === 'local' && same(fs.realpathSync.native(w.path), real)), 'Unregistered project worktree')
  const origin = git(real, ['remote', 'get-url', 'origin'])
  need([`https://github.com/${REPO}.git`, `https://github.com/${REPO}`, `git@github.com:${REPO}.git`].includes(origin), 'Origin mismatch')
  const source = fs.realpathSync.native(registration.source)
  need(same(git(real, ['rev-parse', '--path-format=absolute', '--git-common-dir']), git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir'])), 'Worktree not rooted in registered source repository')
  return real
}
function call(command, args, cwd, values, required = [], input) {
  const result = spawnSync(command, args, { cwd, env: childEnvironment(values, required), input, shell: false, windowsHide: true, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 })
  // Do not echo arbitrary stderr, argv, environment, or exception object.
  need(!result.error && result.status === 0, `Controlled command failed (${path.basename(command)} exit ${result.status ?? 'unknown'}); output suppressed`)
  return redact(result.stdout, values)
}
export function registration(config) {
  const result = JSON.parse(call(ORCA, ['worktree', 'list', '--repo', `id:${REPO_ID}`, '--json'], config.source, {}))
  need(result.ok === true && Array.isArray(result.result?.worktrees), 'Cannot verify native Orca worktree registration')
  return { ...config, registered: result.result.worktrees }
}
export function runControlled({ cwd, registration: reg, values, command, args }) {
  const root = validateProject(cwd, reg)
  need(Array.isArray(args) && args.every(a => typeof a === 'string' && !a.includes('\0')), 'Controlled argv required')
  let allowed = false
  if (command === 'gh') {
    // REST GET only, pinned repository, no caller headers/hostname/method/query fields.
    allowed = args.length === 2 && args[0] === 'api' && new RegExp(`^repos/${REPO}/(?:issues(?:/[1-9][0-9]*)?|pulls(?:/[1-9][0-9]*)?|commits/[a-f0-9]{40}(?:/check-runs)?|actions/runs/[1-9][0-9]*(?:/jobs)?|branches/(?:dev|test|prod|main)|releases(?:/tags/v[0-9A-Za-z.-]+)?)$`).test(args[1])
    allowed ||= args.length === 2 && args[0] === 'api' && new RegExp(`^repos/${REPO}/contents/(?:scripts/release-candidate(?:-cli)?\\.mjs|\\.github/workflows/release\\.yml)\\?ref=[a-f0-9]{40}$`).test(args[1])
    allowed ||= args.length === 2 && args[0] === 'api' && new RegExp(`^repos/${REPO}/git/ref/heads/[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$`).test(args[1]) && !args[1].includes('..') && !args[1].includes('//')
    allowed ||= args.length === 4 && args[0] === 'api' && args[2] === '--paginate' && args[3] === '--slurp' && new RegExp(`^repos/${REPO}/(?:issues\\?state=all&per_page=100|pulls\\?state=all&per_page=100|actions/runs/[1-9][0-9]*/jobs\\?per_page=100|commits/[a-f0-9]{40}/check-runs\\?per_page=100)$`).test(args[1])
    // Only the fixed claim query. GitHub runs GraphQL over POST alone; a GET is answered with the introspection schema.
    allowed ||= [8, 10].includes(args.length) && args[0] === 'api' && args[1] === 'graphql' && args[2] === '--method' && args[3] === 'POST' && args[4] === '-f' && args[5] === `query=${CLAIM_ELIGIBILITY_QUERY}` && args[6] === '-F' && /^issue=[1-9][0-9]*$/.test(args[7]) && (args.length === 8 || (args[8] === '-f' && /^cursor=[a-zA-Z0-9+/=_-]{1,1000}$/.test(args[9])))
  } else if (command === ORCA) {
    allowed = (args.length === 6 && args[0] === 'orchestration' && args[1] === 'worker-show' && args[2] === '--dispatch' && /^[\w-]+$/.test(args[3]) && args[4] === '--json' && args[5] === '--full') ||
      (args.length === 8 && args[0] === 'orchestration' && args[1] === 'inbox' && args[2] === '--run' && /^[\w-]+$/.test(args[3]) && args[4] === '--limit' && args[5] === '1000' && args[6] === '--json' && args[7] === '--full') ||
      (args.length === 8 && args[0] === 'orchestration' && args[1] === 'inbox' && args[2] === '--terminal' && /^orca_session_id:[a-zA-Z0-9-]{1,100}$/.test(args[3]) && args[4] === '--limit' && args[5] === '100' && args[6] === '--json' && args[7] === '--full') ||
      (args.length === 3 && args[0] === 'bot' && args[1] === 'list' && args[2] === '--json') ||
      (args.length === 6 && args[0] === 'bot' && args[1] === 'chats' && args[2] === '--bot' && /^[a-z0-9-]+$/.test(args[3]) && args[4] === '--all' && args[5] === '--json') ||
      (args.length === 6 && args[0] === 'agent' && args[1] === 'read' && /^orca_session_id:[a-zA-Z0-9-]{1,100}$/.test(args[2]) && args[3] === '--limit' && args[4] === '100' && args[5] === '--json')
    allowed ||= args.length === 4 && args[0] === 'automations' && args[1] === 'show' && Object.values(AUTOMATIONS).includes(args[2]) && args[3] === '--json'
    allowed ||= [7, 9].includes(args.length) && args[0] === 'automations' && args[1] === 'runs' && args[2] === '--id' && Object.values(AUTOMATIONS).includes(args[3]) && args[4] === '--limit' && args[5] === '100' && (args.length === 7 ? args[6] === '--json' : args[6] === '--cursor' && /^\d+$/.test(args[7]) && args[8] === '--json')
  }
  need(allowed, 'Command/argv not in controlled allowed set')
  return call(command, args, root, values, command === 'gh' ? ['GH_TOKEN'] : [])
}

// Only runtime's intent executor uses this narrower write adapter. It checks the gate
// again immediately before child execution; arbitrary executable/argv is never accepted.
export function writeGitHub({ cwd, registration: reg, values, state, op, operationGate }) {
  const root = validateProject(cwd, reg)
  operationGate(state, op)
  const args = gitHubWriteArgs(op)
  return call('gh', args, root, values, ['GH_TOKEN'], args.includes('--body-file') ? gitHubBody(op) : undefined)
}
export function gitHubWriteArgs(op) {
  let args
  if (op.kind === 'issue-create') args = ['issue', 'create', '--repo', REPO, '--title', op.title, '--body-file', '-']
  else if (op.kind === 'feature-pr') args = ['pr', 'create', '--repo', REPO, '--base', 'dev', '--head', op.branch, '--title', op.title, '--body-file', '-']
  else if (PROMOTION_PRS[op.kind]) args = ['pr', 'create', '--repo', REPO, '--base', op.baseRef, '--head', op.headRef, '--title', op.title, '--body-file', '-']
  else if (['merge-feature', 'promote-test', 'promote-prod', 'promote-main'].includes(op.kind)) args = ['pr', 'merge', String(op.pr), '--repo', REPO, '--merge', '--match-head-commit', op.headSha]
  else if (op.kind === 'close-issue') args = ['issue', 'close', String(op.issue), '--repo', REPO]
  else throw new Error('Release is executed by canonical workflow; use validated gate + native workflow dispatch')
  need(args.every(a => typeof a === 'string' && !a.includes('\0')), 'Invalid operation argv')
  return args
}
