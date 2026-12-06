#!/usr/bin/env node
// Post-release plugin market helper (Minor/Major releases -> Awesome DSH Plugin PR + four-source check + Bruce star probe).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { REPO, need } from './protocol.mjs'
import { childEnvironment, loadLibrary } from './env.mjs'

export const AWESOME_UPSTREAM = 'awesome-dsh-plugin/awesome-dsh-plugin'
export const AWESOME_FORK = 'qianxi-00/awesome-dsh-plugin'
export const AWESOME_YAML_PATH = 'data/plugins/qianxi-00__dsh-paper-workbench.yml'
export const BRUCE_STAR_THRESHOLD = 5

export function parseSemver(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(version || '').replace(/^v/, ''))
  need(m, `Invalid semver version: ${version}`)
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] || null, normalized: `${m[1]}.${m[2]}.${m[3]}${m[4] ? '-' + m[4] : ''}` }
}

export function shouldSubmitMarketPr(version, { forcePatch = false } = {}) {
  const v = parseSemver(version)
  if (v.prerelease) return { eligible: false, reason: 'prerelease/canary versions do not submit to plugin markets' }
  if (v.patch > 0 && !forcePatch) return { eligible: false, reason: 'patch release skipped by Minor/Major market policy (pass --force-patch to override)' }
  return { eligible: true, version: v.normalized, kind: v.minor === 0 && v.patch === 0 ? 'major' : v.patch === 0 ? 'minor' : 'patch' }
}

export function patchAwesomeYaml(yamlText, { version }) {
  const v = parseSemver(version).normalized
  const tarballUrl = `https://github.com/${REPO}/releases/download/v${v}/dsh-paper-workbench-${v}.tgz`
  let updated = yamlText
  let touched = 0
  if (/^version:\s*["']?[^"'\r\n]+["']?/m.test(updated)) {
    updated = updated.replace(/^(version:\s*)["']?[^"'\r\n]+["']?/m, `$1"${v}"`)
    touched++
  }
  if (/https:\/\/github\.com\/qianxi-00\/dsh-paper-workbench\/releases\/download\/v[^\s"']+\.tgz/.test(updated)) {
    updated = updated.replace(/https:\/\/github\.com\/qianxi-00\/dsh-paper-workbench\/releases\/download\/v[^\s"']+\.tgz/g, tarballUrl)
    touched++
  }
  need(touched > 0, 'Awesome YAML did not match expected version or tarball pattern')
  return { updated, changed: updated !== yamlText, tarballUrl, version: v }
}

export function buildCompareUrl({ forkOwner = 'qianxi-00', branch }) {
  return `https://github.com/${AWESOME_UPSTREAM}/compare/main...${forkOwner}:${branch}?expand=1`
}

export function checkBruceEligibility(stars) {
  const count = Number(stars) || 0
  return { stars: count, threshold: BRUCE_STAR_THRESHOLD, eligible: count >= BRUCE_STAR_THRESHOLD, action: count >= BRUCE_STAR_THRESHOLD ? 'ready-for-packages-mapping-pr' : 'wait-for-stars' }
}

export function resolveNpmCommand(args) {
  const npmCli = [
    path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
  ].find(fs.existsSync)
  need(npmCli, 'npm CLI entrypoint (npm-cli.js) not found next to Node executable')
  return { bin: process.execPath, args: [npmCli, ...args] }
}

function runCmd(bin, args, { cwd, env, input } = {}) {
  let execBin = bin, execArgs = args
  if (bin === 'npm') {
    const resolved = resolveNpmCommand(args)
    execBin = resolved.bin
    execArgs = resolved.args
  }
  const res = spawnSync(execBin, execArgs, { cwd, env, input, encoding: 'utf8', timeout: 120000, shell: false, windowsHide: true })
  return { ok: !res.error && res.status === 0, status: res.status, stdout: (res.stdout || '').trim(), stderr: (res.stderr || '').trim() }
}

export function runMarketUpdate({ version, apply = false, forcePatch = false, repoRoot = process.cwd() }) {
  const gate = shouldSubmitMarketPr(version, { forcePatch })
  if (!gate.eligible) return { skipped: true, ...gate }
  const values = loadLibrary()
  const ghEnv = childEnvironment(values, ['GH_TOKEN'])

  // 1. Check Bruce star count
  const repoInfo = runCmd('gh', ['api', `repos/${REPO}`, '--jq', '.stargazers_count'], { cwd: repoRoot, env: ghEnv })
  const bruce = repoInfo.ok ? checkBruceEligibility(Number(repoInfo.stdout)) : { eligible: false, error: 'failed to query stargazers_count' }

  // 2. Run four-source distribution check (best effort; non-zero means outdated/not-listed, which is expected pre-PR)
  const distCheck = runCmd(process.execPath, [path.join(repoRoot, 'scripts/check-distribution.mjs'), '--target-version', gate.version], { cwd: repoRoot, env: ghEnv })
  let distribution = null
  try { distribution = JSON.parse(distCheck.stdout) } catch { distribution = { exitCode: distCheck.status } }

  const branch = `update/dsh-paper-workbench-v${gate.version}`
  const compareUrl = buildCompareUrl({ branch })
  if (!apply) {
    return { mode: 'dry-run', version: gate.version, awesomeBranch: branch, compareUrl, bruce, distribution }
  }

  // 3. Verify npm latest & GitHub Release vX.Y.Z exist before submitting PR
  const rel = runCmd('gh', ['release', 'view', `v${gate.version}`, '--repo', REPO, '--json', 'tagName,isDraft,isPrerelease'], { cwd: repoRoot, env: ghEnv })
  need(rel.ok, `GitHub Release v${gate.version} not found; refusing market PR`)
  const relJson = JSON.parse(rel.stdout)
  need(!relJson.isDraft && !relJson.isPrerelease, `Release v${gate.version} is draft/prerelease; refusing market PR`)

  const npmLatest = runCmd('npm', ['view', 'dsh-paper-workbench', 'dist-tags.latest', '--registry', 'https://registry.npmjs.org'], { cwd: repoRoot, env: ghEnv })
  need(npmLatest.ok && npmLatest.stdout === gate.version, `npm latest (${npmLatest.stdout || 'unknown'}) does not match ${gate.version}`)

  // 4. Sync fork, update YAML, push branch, attempt upstream PR (graceful fallback to compareUrl on permission error)
  runCmd('gh', ['repo', 'sync', AWESOME_FORK, '--branch', 'main'], { cwd: repoRoot, env: ghEnv })
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-market-pr-'))
  try {
    const clone = runCmd('gh', ['repo', 'clone', AWESOME_FORK, temp, '--', '--depth=1', '--branch', 'main'], { cwd: repoRoot, env: ghEnv })
    need(clone.ok, `Failed to clone ${AWESOME_FORK}`)
    const yamlFile = path.join(temp, AWESOME_YAML_PATH)
    need(fs.existsSync(yamlFile), `Missing ${AWESOME_YAML_PATH} in fork`)
    const patched = patchAwesomeYaml(fs.readFileSync(yamlFile, 'utf8'), { version: gate.version })
    if (!patched.changed) {
      return { mode: 'apply', status: 'already-up-to-date', version: gate.version, bruce, distribution }
    }
    fs.writeFileSync(yamlFile, patched.updated, 'utf8')
    need(runCmd('git', ['checkout', '-B', branch], { cwd: temp, env: ghEnv }).ok, 'Failed to create fork branch')
    need(runCmd('git', ['-c', 'user.name=Qian Xi', '-c', 'user.email=1964055097@qq.com', 'commit', '-am', `Update qianxi-00/dsh-paper-workbench to v${gate.version}`], { cwd: temp, env: ghEnv }).ok, 'Failed to commit YAML update')
    need(runCmd('git', ['push', '-f', 'origin', branch], { cwd: temp, env: ghEnv }).ok, 'Failed to push fork branch')

    const title = `Update qianxi-00/dsh-paper-workbench to v${gate.version}`
    const body = `Update \`qianxi-00/dsh-paper-workbench\` to formal release \`v${gate.version}\`.\n\n- GitHub Release: https://github.com/${REPO}/releases/tag/v${gate.version}\n- npm: \`dsh-paper-workbench@${gate.version}\`\n- Tarball: ${patched.tarballUrl}`
    const pr = runCmd('gh', ['pr', 'create', '--repo', AWESOME_UPSTREAM, '--base', 'main', '--head', `qianxi-00:${branch}`, '--title', title, '--body', body], { cwd: temp, env: ghEnv })
    if (pr.ok) {
      return { mode: 'apply', status: 'pr-created', prUrl: pr.stdout, version: gate.version, bruce, distribution }
    }
    return {
      mode: 'apply',
      status: 'fork-pushed-manual-pr-required',
      reason: 'GH_TOKEN lacked upstream createPullRequest permission; open compareUrl to finish in one click',
      compareUrl,
      version: gate.version,
      bruce,
      distribution,
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const vIdx = args.indexOf('--version')
  const version = vIdx >= 0 ? args[vIdx + 1] : ''
  const apply = args.includes('--apply')
  const forcePatch = args.includes('--force-patch')
  try { console.log(JSON.stringify(runMarketUpdate({ version, apply, forcePatch }), null, 2)) }
  catch (err) { console.error(JSON.stringify({ error: err.message })); process.exitCode = 1 }
}
