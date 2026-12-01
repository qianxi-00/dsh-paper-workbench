# 纠正后入口与受控 PR 操作

2026-12-01。以下为 root/operator 的操作契约；本 worker 没有执行 init、真实 claim、issue/PR 写入、workflow 或 schedule。两个现有 automation 继续 disabled，开启与 drill 由 root 负责。

## 两个静态启动标记

Open prompt 必须原样含：

```text
orca-loop/launch/v1:fa4aaefb-1cdf-44d3-ac9a-1aecdf165e2f:Open
```

Close prompt 必须原样含：

```text
orca-loop/launch/v1:829dcef9-488b-4e54-95d4-63b7e03112a7:Close
```

prompt 其余部分要求 leader 在本次 native fresh chat 调用 trigger、处理该轮并结束。没有动态 UUID 宏、第三个 launcher 或额外定时器。调用 trigger 的 JSON 只需 type、对应 automationId、实际 leaderSessionId。runtime 会覆盖 eventId=chatId、runId=`run-`+chatId、roundId=`round-`+chatId，并读取固定 snapshot。

native `bot chats --all --json` 实际仅暴露 id/title/lastActivityAt/lastAsked/lastSaid/home/self/closed，没有 createdAt/event/launch ID；fresh 判定不使用 TTL。首次 trigger 另读 `orca agent read orca_session_id:实际ID --limit 100 --json`，要求 exact session/kind=chat、limited=false、state=working、仅一个初始 user launch message、正确静态标记及无已完成 lastSaid。允许本轮 assistant 进度和 tool 初始化条目；旧对话第二条 user、已有回答、缺/截断历史均拒绝。已持久化的同轮后续操作使用该 launch digest 绑定与 active chat 检查，精确 event 重放复用原 snapshot。

## init 配置

用结构化文件工具将以下对象保存为受控 config.json，再调用 `node scripts/loop/runtime.mjs init --input config.json`。默认 sidecar 为源码既有的 `C:/Users/15146/loop/dsh-paper-workbench/runtime`；drill 必须显式传独立 `--dir`，不能误初始化真实 sidecar。

```json
{
  "project": "github:qianxi-00/dsh-paper-workbench",
  "repoId": "0fb1cf81-9fa3-4b3a-b6f3-caf6af841f6f",
  "source": "C:/Users/15146/Job Coding/dsh-paper-workbench",
  "automations": {
    "Open": "fa4aaefb-1cdf-44d3-ac9a-1aecdf165e2f",
    "Close": "829dcef9-488b-4e54-95d4-63b7e03112a7"
  },
  "roles": {
    "leader": {"id":"a48e792a-ea6e-4e95-b1df-94d41693a724","name":"leader"},
    "open-a": {"id":"f933d449-c7ac-4dea-9a15-13f5fa76f682","name":"open-a"},
    "open-b": {"id":"27c9d588-01f7-4e4f-849a-60d176babe0f","name":"open-b"},
    "close-dev": {"id":"cffc9f8c-1bf2-49b7-944a-3e95f91a6a47","name":"close"},
    "close-qa": {"id":"a322e28f-d6c6-4f60-b2ed-ca4d9dc70b2a","name":"close-qa"},
    "close-release": {"id":"9e1d7b00-520f-4b43-81c3-10fcbdd271ba","name":"close-release"}
  }
}
```

配置不含密钥；凭证从既有 env helper 读取，canonical signer trust 由 parent operator 注入。source 必须与已登记的本机 checkout 一致，不能用嵌套同名旧项目替代。

## CLI 顺序

所有 `--input` 文件通过结构化文件工具创建，使用实际 show/dispatch/native 回执中的 ID，不填虚构 PR/task/worker。每个写命令的 `--expect` 都取紧邻之前 `show` 的 revision；出现 CAS_CONFLICT 则重新读状态，不能盲重放外部动作。下面 PowerShell 函数只读 runtime JSON，不直接读写磁盘文件。

```powershell
function Invoke-Loop($Command, $InputFile) {
  $state = node scripts/loop/runtime.mjs show | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0) { throw 'show failed' }
  node scripts/loop/runtime.mjs $Command --input $InputFile --expect $state.revision
  if ($LASTEXITCODE -ne 0) { throw 'runtime rejected; inspect state before continuing' }
}
```

初始顺序：init → trigger → claim（Close）或 role-question intents（Open）→ execute role question → assign → report。Open 两报告均 PASS 后，issue-create 输入只有 `{id,kind:"issue-create",roundId,actor:"leader"}`，正文/findings/provenance 由 state 生成；再 execute。Close 每个 role question 输入需 actor=leader/fromSessionId=本轮实际 leader chat/role/attempt/roundId/issue；所有 worker assignment/report 身份来自真实 dispatch。closed question 的恢复命令仍是 `reconcile`，输入 `{id:原questionIntentId}`，然后新 question 的 attempt 严格加一。

feature/dev PR 的现有 intent/execute → merge-feature/execute 完成且 stage=DEV_MERGED 后，按下列真实生产命令次序继续。每个 JSON 的 id 由 leader 生成唯一值；roundId/issue 保持原 owner，不能另起 Close round 偷换所有权。

1. `promote-test-create.json`：`{id,kind:"promote-test-pr",roundId,issue}`。`Invoke-Loop intent promote-test-create.json`；再以返回的同一 id 创建 `{id}` 的执行文件，`Invoke-Loop execute promote-test-execute.json`。runtime 读取真实 dev/test heads 与 trees、独立 feature QA tree、六项 exact CI，持久化 marker 后才创建 dev→test PR。
2. `promote-test-merge.json`：`{id,kind:"promote-test",roundId,issue,creationIntentId:上一步实际creation id}`。`Invoke-Loop intent promote-test-merge.json`；再 `Invoke-Loop execute promote-test-merge-execute.json`。PR 号/head/base/tree 从已确认创建 intent 回绑，不由 caller 提供占位数；merge 前重新检查 native PR 与 CI，使用 `--merge --match-head-commit`，不使用 admin 或 direct branch write。
3. stage=CANDIDATE_QA 后，close-qa 必须对实际 test SHA/tree 发起新 question/worker/assignment/report。只有 CANDIDATE_QA_PASS 才可继续。
4. `promote-prod-create.json`：`{id,kind:"promote-prod-pr",roundId,issue}`，依次 `Invoke-Loop intent promote-prod-create.json`、`Invoke-Loop execute promote-prod-execute.json`。接着以 `{id,kind:"promote-prod",roundId,issue,creationIntentId:实际creation id}` 调用 intent，再 execute 同 merge id，进入 PROD_READY。
5. 执行既有 canonical QA→canary→probe→stable 协议；24h、签名、registry、Windows smoke 等条件不因 PR 创建而放宽。stable workflow 回执、canonical envelope、candidate-gate 必须确认稳定发布。
6. `promote-main-create.json`：`{id,kind:"promote-main-pr",roundId,issue}`。依次 intent、execute；runtime 首先重新调用 canonical verify-state stable，并绑定 candidateId/gateRevision、prod SHA/tree、实际 main base，再创建 prod→main PR。baseline 用 baseline=true 代替 issue。
7. `{id,kind:"promote-main",roundId,issue,creationIntentId:实际creation id}` 依次 intent、execute，进入 MAIN_SYNCED。存在未对账 release/rollback 时禁止同步。此阶段不调用 stable 发布第二次。
8. 最后执行既有 release verify-close；canonical 再验证 registry/release/tag 与 prod/main PR merge/tree 同步。只有 close gate 的 DELIVERED 结果才能执行 close-issue。

任何 create/merge 丢回执、RUNNING 或 UNKNOWN：以原 id 调用 `Invoke-Loop reconcile 原执行文件`；完整分页 marker 查询唯一命中且精确 repo/source/base/head/tree 相符才确认。零条结果不会授权 UNKNOWN 重发；多条 marker、冲突 PR 或身份变化停止并保留证据。不得换 id 创建第二条 PR 来绕过不确定结果。已完整合并的旧 promotion 后，只有新的 exact source head 才可开启下一次开发/QA 修复循环；无任意次数上限。

`gh pr create --help`、`gh pr merge --help` 与安装版 Orca send/bot chats/agent read help 已只读核对；本工具的 `--base/--head/--title/--body` 与 `--merge/--match-head-commit` 均来自实际帮助。所有真实 PR、初始化 drill、启用和发布仍由 root 验收，本次只运行 fake/临时目录测试。
