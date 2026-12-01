# Orca Loop v3 runtime 实现与验证结果

日期：2026-11-30，Asia/Shanghai。本文记录已有 Scope A 实现的续接、修正、验证及本地交付；本次跟进的运行时/环境验证和冻结代码后的完整 npm test（含 posttest）均 exit 0，外部发布与真实六角色自动化仍未验收。

## 实际执行身份与继承关系

| 字段 | 实际值及证据 |
| --- | --- |
| 当前 Run | `run_66c993a7129e` |
| 当前跟进 Task | `task_14ffb90a8fa9` |
| 当前新 Dispatch | `ctx_50db6bab593c` |
| 当前 Worker | `structworker_c7ee412b-2540-42b2-bcd9-f7fedd0084c3` |
| 当前 Session | `orca_session_id:8f99ff9d-c032-47fa-8d0e-63ee2502f6ad` |
| Coordinator Session | `orca_session_id:c4e8b35f-8613-40f0-bfc6-337699122477` |
| Orca Worktree ID | `0fb1cf81-9fa3-4b3a-b6f3-caf6af841f6f::C:/Users/15146/orca/workspaces/dsh-paper-workbench/orca-loop-v3-runtime` |
| 实际工作目录 | `C:/Users/15146/orca/workspaces/dsh-paper-workbench/orca-loop-v3-runtime` |
| 实际分支 | `agent/orca-loop-v3-runtime` |
| 基线 Commit | `f9220bd289a8d55d302871a3cd4dc63b2c9a49c6` |
| 基线 Tree | `ba2d86bd2a9545c5f98079a1e8344daa0d0d6104` |
| 实现 Commit | `b6a19038d1fc05ba036d2bc881f5bf9f35f391df` |
| 实现 Tree | `ebc92bb147eac70f075b5fad0c248f60d98e4612` |
| 实现提交父节点 | `f9220bd289a8d55d302871a3cd4dc63b2c9a49c6` |
| Author / Committer | `Qian Xi <1964055097@qq.com>`，提交前由仓库实际 config 核对 |
| 实现提交时间 | `2026-11-30T21:00:51+08:00` |
| 实现提交说明 | `feat(loop): prevent unverified retries and release promotion` |
| 本机工具 | Node `v24.20.0`、Python `3.13.15`、Orca `1.4.283` |

`orca orchestration worker-show --dispatch ctx_50db6bab593c --json` 返回当前 Task、Run、Worker、Worktree，且为 `state=ready / stage=input_accepted / liveness=live / activity=working`；这是执行中原生回执，不是伪造的完成回执。开始时通过 `task-update --from` 报告了同一组真实身份。

实现提交及本文均由当前新 Dispatch 写入：commit 工具结果为 `62dc78`，文档原生补丁后暂存并读回的工具结果为 `32cae8`；commit 的实际墙钟时间见上表，文档写入工具未提供墙钟时间戳，不补造。coordinator 在 `msg_76fbfd972759` 独立确认实际 commit/tree、身份及仅新增本文暂存的状态；旧 Dispatch 的迟到 status 不算当前 worker 的完成，也未因此恢复旧 worker。

原始任务为 `task_b8866d7c5a10 / ctx_0af6176d743f`，按 coordinator 交接属于历史 failed；同一跟进 Task 的旧尝试 `ctx_d8f761d0a332` 已 failed/stopped。当前新 Dispatch 的完成只结算本次跟进，不会让原始失败 Task 自动变成 succeeded。上述历史状态来自 coordinator 消息 `msg_3b445d1bb29d`，没有冒充本会话重新查询出的完成结果。

本会话继承同一工作树中已暂存的 15 个新增文件和 AM 修正，未重建实现，未 reset、clean、drop 或改写无关文件。交接要求的七处 EOF 空行在本会话开始前已清理；本会话实际 `git diff --check` 和 `git diff --cached --check` 均无诊断，故没有盲目重复删除。历史不可解析的 staged-tree 没有用作本次证据。

## 交付文件与本轮修正

实现提交只新增以下 15 个文件，共 1434 行；本文是后续独立的证据文档，位于同一允许范围内。

```text
agent-docs/loop/README.md
agent-docs/loop/close-dev.md
agent-docs/loop/close-qa.md
agent-docs/loop/close-release.md
agent-docs/loop/implementation-plan.md
agent-docs/loop/leader.md
agent-docs/loop/open-a.md
agent-docs/loop/open-b.md
scripts/loop/env.mjs
scripts/loop/native.mjs
scripts/loop/protocol.mjs
scripts/loop/runtime.mjs
scripts/loop/state.mjs
scripts/test-loop-env.mjs
scripts/test-loop-runtime.mjs
```

继承并验证的实现包含进程锁、revision CAS、原子状态替换、事件/claim/报告幂等、intent/outbox、死进程锁显式恢复、未知外部结果隔离、角色/attempt/SHA/tree 校验、独立 QA 和 FAIL 回流、最小子进程环境及 release/v1 集成接缝。已有 seam 修正包括 Open bot-answer 的确定性 `bot-answer:` receipt、最新 native CI 选择以及 safely FAILED candidate 的后续 promotion 校验。

本会话首次测试发现 Close 提示头仍把 question ID 当作通用 task/dispatch，导致已有回归失败。本轮只修正相关提示和断言：Open 保留已核验的 bot-answer 身份；Close 以 `questionTaskId/botId/chatId/attempt` 关联角色提问，`taskId/dispatchId/workerId` 从实际委派子 worker 的 Orca receipt 取得，不能换成提问 ID、role bot ID 或子 worker chatId；QA 使用当前 stage 的确切目标 SHA/tree，并保留 retry attempt。`leader.md` 记录同一接口，测试还拒绝错误 `questionTaskId`。

读代码使用真实新增文件的原生 Git diff；没有用 Git show、no-index diff、GUI、shell/Node 文件读取代替缺失的结构化 Read。修改及本文写入使用结构化 `apply_patch`，每次均收到成功回执，并经实际 Git diff 读回；没有 shell/Node 文件写入、日志重定向或 UNC 绕行。测试自身的正常临时文件操作不属于手工文件工具替代。

## 验证命令、退出码与证据

| 本次实际命令 / 动作 | 结果与范围 |
| --- | --- |
| `git status --short --branch`、`git rev-parse HEAD`、`git config user.name`、`git config user.email` | 起点为指定分支和基线；保留 15 个 A/AM 文件；身份为指定姓名邮箱 |
| 首次 `node scripts/test-loop-runtime.mjs` | exit **1**；`test-loop-runtime.mjs:84` 的 Close prompt 正则失败，未报成通过 |
| 首次 `node scripts/test-loop-env.mjs` | exit **0** |
| 提示修正后的 runtime/env 测试 | 两者 exit **0** |
| 仅临时恢复旧 CI `.reverse()` 的原生补丁，再运行 runtime 测试 | exit **1**；`test-loop-runtime.mjs:73` 报 `Missing expected exception`，期望 `/CI not successful/i`；旧 run100 始终 success，新 run200 为 failure，native check_runs 顺序为 `[200,100]`，因此旧代码错误接受 run100，被回归实际抓住 |
| 恢复新 CI 选择后 `node scripts/test-loop-runtime.mjs` | exit **0**；failure/pending 的 run200 均不能回退旧 success，最新 success 时选择 run200 |
| 最后 Close correlation 修正后 runtime/env 再测 | 两者 exit **0**；12 组 runtime PASS，env 隔离/argv/脱敏/项目身份检查 PASS；无本组 SKIP |
| 对 7 个新增 `.mjs` 逐个 `node --check` | exit **0** |
| `node scripts/loop/runtime.mjs --help` | exit **0**，公开 CLI 命令和 revision/UNKNOWN 边界符合 runbook |
| 第一次完整隔离 `npm test` | exit **0**；自动执行 `posttest`，不是只跑了 test 主链；原始输出保留在本会话工具结果中 |
| 实现 Commit 冻结后的 runtime/env 与完整 `npm test` | runtime/env 均 exit **0**；完整 npm test 自动含 posttest，最终 `FROZEN_NPM_TEST_WITH_POSTTEST_EXIT=0`；启动工具结果 `55e073`、结束 `7cbba1`，验证的是上表确切实现 Commit/Tree |
| `git diff --cached --check`、`git diff --check`，proper staging 后再核对 | exit **0**；15 个实现文件全部在允许 scope，未改 package.json 或发布文件 |
| `git write-tree`、本地 `git commit`、`git rev-parse HEAD`、`git rev-parse 'HEAD^{tree}'` | exit **0**；实际实现 Commit/Tree 见上表，index Tree 与实现 Commit Tree 相同；提交后工作树干净 |

临时 RED 补丁只用于证明回归有效，已通过结构化补丁恢复，未进入实现提交。RED 与 GREEN 均为本会话实际输出，不借用前 worker 的验证结论。

冻结复验的 posttest 实际执行 distribution 12 项、zhpdf-jobs 5 项、batch-layout 1 项，均 fail 0 / skipped 0。coordinator 在 `msg_fb744de1900a` 另报 leader 独立于本 worker、在同一冻结 SHA/tree 的隔离环境跑过 runtime 12 PASS 组及 env 1 PASS 组、均 exit 0；这是独立复核来源，未混入本会话自测计数。

第一次全套的隔离根为 `C:/Users/15146/AppData/Local/Temp/pb-loop-npm-4d4b070dacdb470f85b3bcb47ade7173`。冻结复验根为 `C:/Users/15146/AppData/Local/Temp/pb-loop-frozen-251efed1ba1845c4a3b0981f5ba8071e`，开始时原生 Git 打印的 SHA/tree 正是上表实现身份，且 `REMAINING_NONEMPTY_AUTH_NAMES=0`。

冻结复验实际准备与命令如下；环境只影响该测试进程及其子进程，未全局修改用户 profile 或 Library。测试脚本还会按自身契约建立独立临时库。

```powershell
$testRoot = Join-Path $env:TEMP ('pb-loop-frozen-' + [guid]::NewGuid().ToString('N'))
$env:DSH_PAPER_PYTHON = 'C:/Users/15146/AppData/Roaming/uv/python/cpython-3.13.15-windows-x86_64-none/python.exe'
$env:PATH = 'C:\Users\15146\AppData\Roaming\uv\python\cpython-3.13.15-windows-x86_64-none;' + $env:PATH
$env:DSH_PAPER_WORKBENCH_DATA = Join-Path $testRoot 'data'
$env:DSH_HOME = Join-Path $testRoot 'dsh'
$env:DSH_PROFILE_DIR = Join-Path $testRoot 'dsh-profile'
$env:DSH_CACHE_DIR = Join-Path $testRoot 'dsh-cache'
$env:USERPROFILE = Join-Path $testRoot 'profile'
$env:APPDATA = Join-Path $testRoot 'profile/AppData/Roaming'
$env:LOCALAPPDATA = Join-Path $testRoot 'profile/AppData/Local'
$env:XDG_CONFIG_HOME = Join-Path $testRoot 'config'
$env:XDG_DATA_HOME = Join-Path $testRoot 'share'
$env:XDG_CACHE_HOME = Join-Path $testRoot 'cache'
$env:NPM_CONFIG_CACHE = Join-Path $testRoot 'npm-cache'
$env:UV_CACHE_DIR = Join-Path $testRoot 'uv-cache'
$env:HF_HOME = Join-Path $testRoot 'hf-cache'
$env:TORCH_HOME = Join-Path $testRoot 'torch-cache'
$env:PYTHONUTF8 = '1'
$env:PB_FORCE_SYNTH_SAMPLE = '1'
Get-ChildItem Env: | Where-Object { $_.Name -match '(?i)(TOKEN|API_KEY|SECRET|PASSWORD|CREDENTIAL|AUTHORIZATION)' } | ForEach-Object { Remove-Item -LiteralPath ('Env:' + $_.Name) }
$env:PADDLE_OCR_TOKEN = ''
Write-Output ('FROZEN_TEST_ROOT=' + $testRoot)
Write-Output ('FROZEN_COMMIT=' + (git rev-parse HEAD))
Write-Output ('FROZEN_TREE=' + (git rev-parse 'HEAD^{tree}'))
Write-Output ('REMAINING_NONEMPTY_AUTH_NAMES=' + (@(Get-ChildItem Env: | Where-Object { $_.Name -match '(?i)(TOKEN|API_KEY|SECRET|PASSWORD|CREDENTIAL|AUTHORIZATION)' -and $_.Value }).Count))
python --version
node scripts/test-loop-runtime.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node scripts/test-loop-env.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm test 2>&1 | ForEach-Object { $line = [string]$_; if ($line -notmatch '^(PASS|✔|\s+✔)\s' -or $line -match 'PASS\s+\d+\s*/|FAIL\s+\d+|SKIP\s+\d+') { Write-Output $line } }
$frozenNpmExit = $LASTEXITCODE
Write-Output ('FROZEN_NPM_TEST_WITH_POSTTEST_EXIT=' + $frozenNpmExit)
exit $frozenNpmExit
```

第一次全套未过滤 stdout/stderr；冻结复验仅在工具输出流省去逐条 PASS，保留全部失败、SKIP、警告、汇总和退出码，不写日志文件。`npm test` 使用仓库现有 test/posttest 链；新增两个 loop 测试按上面的独立命令执行，未擅自改 package.json 集成。

## SKIP、未运行与边界

两次完整链出现以下真实 SKIP / 明确未执行分支；在线结果有变化，逐轮区分，不能把总体 exit 0 写成外部能力全部验收。第一次 arXiv/OpenAlex 脚本为 PASS 9 / FAIL 0 / SKIP 2；冻结轮为 PASS 6 / FAIL 0 / SKIP 5。

| 项目 | 实际原因 |
| --- | --- |
| tools 的在线 paper_search_online | CI 合成样本模式明确跳过外网分支 |
| paper_obsidian 状态与检索 | 当前隔离环境未配置 Obsidian vault |
| 真实库样例集成、getDoc 缓存/sha1、原生 TOC section/outline 页码 | 隔离库无带 text.json 的真实论文，三项 SKIP |
| RETRO 单栏/矢量图、FlashAttention 双栏、单栏正文不切伪表 | 对应真实 PDF 不在本机，三项 SKIP |
| OpenAlex prompt tuning 在线检索 | 第一次 HTTP 429；冻结轮 TLS 握手失败 |
| arXiv prompt tuning 在线检索 | 第一次有结果；冻结轮 TLS 握手失败而 SKIP |
| OpenAlex DOI 单条检索 | 第一次通过；冻结轮 TLS 握手失败而 SKIP |
| fetchArxivMeta 按编号取元数据 | 第一次通过；冻结轮因前一步未取得 arXiv 结果而 SKIP |
| 下载真实 PDF 校验文件头 | 第一次 TLS 握手失败；冻结轮因前一步未取得 arXiv 结果而 SKIP |
| OCR 真机联调 | 未设置 PADDLE_OCR_TOKEN；只执行假 fetch 的协议/取消/上限用例 |

Python 质量回归实际执行了 10 个合成 PDF 测试，结果 OK；`assets/pdf_tool.py --self-test` 返回 `ok:true`。`fitz` 导入打印未来弃用警告，未使测试失败。本地 Node 24 通过不等于已跑 CI 的三系统 × Node20/22 六矩阵；假宿主、假模型、模拟数据库与合成 PDF 的通过也不等于 DSH 真机、真实数据库、真实 OCR 或真实论文质量验收。

以下仍未执行：六个真实 bot 的端到端业务轮转、真实 registry/package 校验、独立 signer 的真实发布链、Windows release host smoke、baseline canary、真实 24h probes、stable/rollback/close、核心分支整合与远端 CI。没有通过调低 clock、补造 worker_done、伪造测试分数或启用 schedule 来替代。

## 六角色与 automation 权威登记

以下 ID 沿用 coordinator 指定的 `msg_a60b46357c5c`，代码对它们作严格匹配；本会话没有查询后再声称它们在线验收通过，也没有修改 bot/UI/model/设置或 schedule。

| 角色 | Bot ID |
| --- | --- |
| leader | `a48e792a-ea6e-4e95-b1df-94d41693a724` |
| open-a | `f933d449-c7ac-4dea-9a15-13f5fa76f682` |
| open-b | `27c9d588-01f7-4e4f-849a-60d176babe0f` |
| close-dev，native bot 名 close | `cffc9f8c-1bf2-49b7-944a-3e95f91a6a47` |
| close-qa | `a322e28f-d6c6-4f60-b2ed-ca4d9dc70b2a` |
| close-release | `9e1d7b00-520f-4b43-81c3-10fcbdd271ba` |

Open automation 为 `fa4aaefb-1cdf-44d3-ac9a-1aecdf165e2f`，Close automation 为 `829dcef9-488b-4e54-95d4-63b7e03112a7`。二者按交接保持 disabled，本会话未运行 enable、timer 或 schedule 写命令。

## 集成接口与已知阻塞

`scripts/loop/runtime.mjs` 是无 scheduler 的 stdlib CLI。读状态用 `show`；`init/recover` 外的状态变更必须带 revision `--expect`。外部操作先持久化 intent，再 native 对账，结果未知时持久 UNKNOWN，不能盲目重试；state/outbox 的完成状态与 QA PASS 分开。

Open 从相同 snapshot/inventory 的两个 fresh bot chat 收取 JSON，由已核验 chat/task/report 的确定性 receipt 去重；caller 不能自带 receipt 冒充 native 观测。Close 的 assignment/report 使用真实 native child Task/Dispatch/Worker 和 role question correlation，`worker_done` sender、pane/incarnation、report digest、SHA/tree、attempt 都必须匹配。只有实际新 CI run 的确切 repo/SHA/tree、workflow 路径和六个所需 job 全 success 才通过，skipped/cancelled/pending/unknown 都不能当 success。

发布规则继续由独立 Scope B 拥有，本工作树没有复制 canary 时钟或签名规则。接缝的确切命令为：

```text
node scripts/release-candidate-cli.mjs dispatch-marker --phase PHASE --ref REF --operation-id OPERATION64 --operation-key KEY64 [--candidate VERSION] [--qa-run RUN] [--canary-number N]
node scripts/release-candidate-cli.mjs recover-dispatch --request FILE --workflow-sha SAVED_MAIN_SHA --not-before INTENT_CREATED_AT_ISO
node scripts/release-candidate-cli.mjs verify-state --state FILE --phase canary|probe|stable|close
```

`releaseDispatchIdentity` 使用 `orca-release/v1` 和 schemaVersion 1，校验 `operationId/phase/ref/candidate/qaRun/canaryNumber`，计算 SHA-256 operationKey 与完整 marker；marker tuple 必须与 canonical helper 相同。recover 只接受 `CONFIRMED` 或 `PENDING` 且 `authorized:false`，对账成功不是发布许可；零条、多条、冲突和未知结果继续拒绝。candidate 的已见 event digest 前缀持久保存，拒绝 fork/truncation；失败 canary 的替换需新版本及可证明没有未对账 stable/rollback 副作用。

运行前须把 `scripts/release-candidate.mjs`、`scripts/release-candidate-cli.mjs` 与带完整 release/v1 marker 的 `.github/workflows/release.yml` 集成并与 pinned main 字节一致；`verify-state` 所需 `RELEASE_TRUSTED_KEYS` 由独立父配置注入，GH credential 经 env helper 最小化传入。helper 缺失、controller 不一致、签名/CI/registry/health 不明都 fail closed，不接收 candidate 自证 trusted key。

本次 `git ls-files --stage -- scripts/release-candidate.mjs scripts/release-candidate-cli.mjs .github/workflows/release.yml` 只列出现有 workflow blob `4332b4dd92a1c3f1ed2e65feac6e86e66bb52d8f`，两个 canonical helper 尚未进入此实现 tree。这是实际集成阻塞，不是已验收的可发布状态；leader 应在独立 release 修正任务 `task_e1f0985ec95e / ctx_63595cf7f26c` 完成并独立复核后整合。coordinator 提到的基线修复 `7929190` 未在本工作树套用；本轮通过记录不表示该独立变更已合并。

## 本地交付约束

实现提交前实际验证了分支、基线、仓库身份、无未暂存内容、15 文件 scope、两种 diff-check；`git write-tree` 的结果与提交后的 quoted `HEAD^{tree}` 相同。只在当前 agent 分支本地提交；未 push、建 PR、合并核心分支、发布、打 tag、dispatch workflow、写 Issue 或启用 automation。coordinator 所有的外部报告与其他 worker 结果文件均未覆盖。

本报告记录的实现 SHA/tree 是可独立复现的代码身份。报告采用后续文档提交，避免把自身尚未存在的 commit hash 冒充事实；最终文档提交 SHA/tree、干净状态与本次跟进 Task/Dispatch 的完成回执由原生 Git 结果和 matching `worker_done` 补充。独立 release reviewer 和 leader 仍负责整合审批，本地验证通过不替代该步骤。
