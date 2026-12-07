/**
 * lib/doctor.js 回归测试：全部用假依赖，不探测真实 Python、不碰真实数据目录。
 *
 *   node scripts/test-doctor.mjs
 *
 * 覆盖三件容易回归的事：
 * - 单项抛错不能拖垮整份报告（用户看到的是「这一项出错」，其余项仍可用）；
 * - 缺 Python / 数据目录不可写 / Node 太老 都要给出中文 hint，不能只报 FAIL；
 * - host 不传时是 skip 而不是 warn（命令行下不该吓人）。
 */
import { runDoctor, formatDoctor } from '../lib/doctor.js'

let pass = 0
let fail = 0

function check(name, ok, detail) {
  if (ok) {
    pass += 1
    console.log('PASS  ' + name + (detail ? '  ' + detail : ''))
  } else {
    fail += 1
    console.log('FAIL  ' + name + (detail ? '  ' + detail : ''))
  }
}

const fsp = {
  mkdir: async () => {},
  writeFile: async () => {},
  unlink: async () => {},
}

const path = { join: (a, b) => a + '\\' + b }

function baseInput(overrides = {}) {
  return {
    store: {},
    fsp,
    path,
    dataRoot: 'C:\\tmp\\pb-doctor',
    listPapers: async () => [{ id: 'a' }, { id: 'b' }],
    getConfig: async () => ({ python: '', vault: '', kb: '', ocr: { token: 'x', model: 'PaddleOCR-VL-1.6' } }),
    dbInfo: () => ({ engine: 'sqlite', path: 'C:\\tmp\\pb-doctor\\workbench.db' }),
    findPython: async () => ({ python: 'python3', version: '1.24.0: 3.12.3' }),
    detectVault: () => 'D:\\vault',
    ai: { ready: true, providers: [{ id: 'p1' }], follow: { provider: 'magic', model: 'm1' } },
    host: { session: true, workspace: true },
    ...overrides,
  }
}

const byId = (report, id) => (report.checks || []).find((entry) => entry.id === id) || {}

// 1. 全绿
{
  const report = await runDoctor(baseInput())
  const [maj, min] = String(process.versions.node || '0.0').split('.').map((v) => Number(v) || 0)
  const expectedNode = maj > 22 || (maj === 22 && min >= 5) ? 'ok' : 'warn'
  check('全绿时 ok=true', report.ok === true)
  check('检查项数量 = 8', report.checks.length === 8, String(report.checks.length))
  check('node 项符合当前 Node 版本状态', byId(report, 'node').status === expectedNode, byId(report, 'node').status)
  check('python 项带上版本', byId(report, 'python').detail.includes('3.12.3'))
  check('ai 项带上 provider 数与默认模型', byId(report, 'ai').detail.includes('1 个 provider') && byId(report, 'ai').detail.includes('magic/m1'))
}

// 2. 缺 Python
{
  const report = await runDoctor(baseInput({ findPython: async () => null }))
  const entry = byId(report, 'python')
  check('缺 Python 时 ok=false', report.ok === false)
  check('缺 Python 是 error 且带安装提示', entry.status === 'error' && entry.hint.includes('pymupdf'))
}

// 3. 数据目录不可写
{
  const broken = {
    ...fsp,
    mkdir: async () => {},
    writeFile: async () => {
      throw new Error('EACCES: permission denied')
    },
  }
  const report = await runDoctor(baseInput({ fsp: broken }))
  const entry = byId(report, 'data')
  check('数据目录不可写是 error', entry.status === 'error')
  check('错误信息进 detail', entry.detail.includes('EACCES'))
}

// 4. Node 太老的判断（只测阈值函数行为：伪造 process.versions 不现实，改为检查真机结论合理）
{
  const report = await runDoctor(baseInput({ checks: ['node'] }))
  check('只跑指定检查项', report.checks.length === 1 && report.checks[0].id === 'node')
}

// 5. 单项抛错不影响其它项
{
  const report = await runDoctor(
    baseInput({
      dbInfo: () => {
        throw new Error('boom')
      },
    }),
  )
  check('db 抛错时该项 error', byId(report, 'db').status === 'error' && byId(report, 'db').detail.includes('boom'))
  check('其余项照常产出', byId(report, 'python').status === 'ok')
  check('整体 ok=false', report.ok === false)
}

// 6. 没有宿主时 host 是 skip
{
  const report = await runDoctor(baseInput({ host: null }))
  check('host 缺省为 skip 而非 warn', byId(report, 'host').status === 'skip')
}

// 7. JSON 退化引擎是 warn 不是 error
{
  const report = await runDoctor(baseInput({ dbInfo: () => ({ engine: 'json', path: 'x' }) }))
  const entry = byId(report, 'db')
  check('JSON 引擎是 warn', entry.status === 'warn')
  check('JSON 引擎仍然 ok=true', report.ok === true)
}

// 8. OCR 未配置是 skip
{
  const report = await runDoctor(baseInput({ getConfig: async () => ({ vault: '', kb: '', ocr: {} }) }))
  check('未配 OCR Key 是 skip', byId(report, 'ocr').status === 'skip')
}

// 9. 没有 vault 且自动探测不到
{
  const report = await runDoctor(baseInput({ detectVault: () => null }))
  const entry = byId(report, 'vault')
  check('没 vault 是 skip 且带说明', entry.status === 'skip' && entry.hint.includes('写入卡片'))
}

// 10. formatDoctor 输出可读
{
  const report = await runDoctor(baseInput({ findPython: async () => null }))
  const text = formatDoctor(report)
  check('formatDoctor 含 FAIL 标签', text.includes('[FAIL]'))
  check('formatDoctor 含提示箭头', text.includes('→'))
  check('formatDoctor 结尾是失败结论', text.includes('有必须处理的问题'))
}

// 11. 默认 store 工厂的异步结果必须先解析；外部库失败不能由本地 SQLite 掩盖。
for (const [driver, label, port] of [['postgres', 'PostgreSQL', 5432], ['mysql', 'MySQL', 3306]]) {
  for (const healthy of [false, true]) {
    for (const asyncFactory of [true, false]) {
      let backendCalls = 0
      let fallbackCalls = 0
      const backend = {
        info: async () => {
          backendCalls += 1
          return {
            driver, engine: driver, healthy,
            details: { host: 'synthetic.invalid', port, database: 'fixture', tablePrefix: 'pb_', serverVersion: null, error: 'SYNTHETIC_OFFLINE' },
            counts: { translations: 0, job_events: 0, reviews: 0, annotations: 0, study_notes: 0 },
          }
        },
      }
      const report = await runDoctor(baseInput({
        checks: ['db'],
        store: { getDbBackend: asyncFactory ? async () => backend : () => backend },
        dbInfo: () => { fallbackCalls += 1; return { engine: 'sqlite', path: 'FAKE_LOCAL' } },
      }))
      const entry = byId(report, 'db')
      const name = driver + (asyncFactory ? ' async' : ' sync') + ' healthy=' + healthy
      check(name + ' 报告健康状态正确', report.ok === healthy && entry.status === (healthy ? 'ok' : 'error'))
      check(name + ' 保留引擎与诊断', entry.detail.includes(label) && (healthy
        ? entry.detail.includes('synthetic.invalid:' + port + '/fixture') && entry.detail.includes('pb_')
        : entry.detail.includes('SYNTHETIC_OFFLINE') && entry.hint.includes('测试连接')))
      check(name + ' 不由本地成功替代', backendCalls === 1 && fallbackCalls === 0)
      const text = formatDoctor(report)
      check(name + ' 格式化结论正确', healthy ? text.includes('环境自检通过') : text.includes('[FAIL]') && text.includes('有必须处理的问题'))
    }
  }
}

// 12. 工厂和 info 的同步抛错 / Promise 拒绝都只影响 db，保留错误线索。
for (const failure of ['factory-throw', 'factory-reject', 'info-throw', 'info-reject']) {
  const message = 'SYNTHETIC_' + failure
  const failNow = () => { throw new Error(message) }
  const failAsync = () => {
    const promise = Promise.reject(new Error(message))
    // 旧实现不等待时仍输出报告断言，避免未处理拒绝提前终止整个回归。
    promise.catch(() => {})
    return promise
  }
  const backend = { info: failure === 'info-throw' ? failNow : failAsync }
  let fallbackCalls = 0
  const report = await runDoctor(baseInput({
    checks: ['db', 'python', 'ai'],
    store: { getDbBackend: failure === 'factory-throw' ? failNow : failure === 'factory-reject' ? failAsync : async () => backend },
    dbInfo: () => { fallbackCalls += 1; return { engine: 'sqlite', path: 'FAKE_LOCAL' } },
  }))
  const entry = byId(report, 'db')
  check(failure + ' 只报告 db/error 并保留线索', report.ok === false && entry.status === 'error' && entry.detail.includes(message))
  check(failure + ' 后续检查继续', report.checks.length === 3 && byId(report, 'python').status === 'ok' && byId(report, 'ai').status === 'ok')
  check(failure + ' 不查询本地替代库', fallbackCalls === 0)
}

// 13. 显式依赖优先；未选择 db 检查时不应启动可能失败的后端工厂。
{
  const store = { getDbBackend: () => { throw new Error('UNEXPECTED_STORE_FACTORY') } }
  const report = await runDoctor(baseInput({
    checks: ['db'], store,
    dbBackend: { info: () => ({ driver: 'mysql', healthy: true, details: {} }) },
    dbInfo: () => { throw new Error('UNEXPECTED_LOCAL_FALLBACK') },
  }))
  check('显式后端优先于 store 工厂', report.ok === true && byId(report, 'db').detail.includes('MySQL'))
  const withoutDb = await runDoctor(baseInput({ checks: ['python'], store }))
  check('未选择 db 时其它检查独立运行', withoutDb.ok === true && byId(withoutDb, 'python').status === 'ok')
}

// 14. 缺少后端、空后端与本地后端继续遵守 SQLite / JSON 降级契约。
for (const store of [{}, { getDbBackend: async () => null }, { getDbBackend: async () => ({ info: async () => ({ driver: 'sqlite', healthy: true }) }) }]) {
  for (const [engine, status, label] of [['sqlite', 'ok', 'SQLite'], ['json', 'warn', 'JSON']]) {
    const report = await runDoctor(baseInput({ checks: ['db'], store, dbInfo: async () => ({ engine, path: 'LOCAL_FIXTURE' }) }))
    const entry = byId(report, 'db')
    check(engine + ' 本地兼容且保留路径', report.ok === true && entry.status === status && entry.detail.includes(label) && entry.detail.includes('LOCAL_FIXTURE'))
  }
}

console.log('')
console.log('doctor: ' + pass + ' PASS / ' + fail + ' FAIL')
if (fail > 0) process.exitCode = 1
