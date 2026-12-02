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

native `bot chats --all --json` 实际仅暴露 id/title/lastActivityAt/lastAsked/lastSaid/home/self/closed，没有 createdAt/event/launch ID；fresh 判定不使用 TTL。首次 trigger 另读 `orca agent read orca_session_id:实际ID --limit 100 --json`，要求 exact session/kind=chat、state=working、完整首条 user launch message、仅一个 user、正确静态标记及无已完成 lastSaid。允许本轮 assistant 进度和 tool 初始化条目；旧对话第二条 user、已有回答、shortened/truncated message、缺失初始消息或达到 100 条窗口均拒绝。

所有首次 trigger 都只读 `orca automations show 实际ID --json` 与两个入口完整分页的 `orca automations runs --id 实际ID --limit 100 [--cursor 原生nextCursor] --json`：配置必须为本地 leader、bot.runsIn=new、reuseSession=false，保存 prompt 必须等于完整首条 user text，所有记录中必须唯一命中同一 automation/chat 的真实 execution ID、launch times 且没有 launch error。Owner 真机证明活动 execution 可为 `status=dispatched` 且 `outputSnapshot=null`；只在 dispatched/running 状态接受 null，已结束记录则必须明确 `truncated=false`，未知或截断状态拒绝。top-level limited=true 也可能仅表示 tool 内容 shortened，而非消息缺失；此时还要求至少一个可见 shortened tool、没有 shortened/truncated 的消息，且窗口小于 100 项。limited=false 时不能藏有 shortened tool。只有这些独立原生证据和未耗尽窗口同时成立才接受；不凭 count<100 单独放行。execution ID、时间、prompt digest 与 historyProof 持久化到本轮 launch binding。automation execution 状态不是聊天 liveness 或 QA 结论；即使记录 completed，聊天仍必须 working 且没有已完成 lastSaid。未知/冲突/不完整分页拒绝。已持久化的同轮 trigger 重放与 role question 使用 immutable launch binding 和未关闭的 active chat 检查，不再要求无已完成回答；精确 event 重放复用原 snapshot。issue 的 reconcile/execute 只核对持久 owner/report/marker，不重新读取聊天 liveness，因此可在原 leader 完成回答后的下一回合续接；已结束的 drill chat 不可充作另一轮 fresh 正例。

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

配置不含密钥；凭证从既有 env helper 读取，canonical signer trust 由 parent operator 注入。source 的精确 guard 仍只允许 `C:/Users/15146/Job Coding/dsh-paper-workbench`。部署前提是 Owner 审核 combined dev PR、确认原 checkout 干净后，正常 fast-forward 到已接受的 combined dev commit，使 runtime 与 canonical helpers 同时存在；本 worker 不修改或部署原 checkout。不能以另一个 worktree、嵌套同名旧项目或放宽 guard 代替此步骤。`RELEASE_TRUSTED_KEYS` 仍是 parent 交给项目 child invocation 的 pinned public map，不进入 magpie credential whitelist、不改全局 Orca env。

## 逻辑轮次、原生 worker Run 与完成回执

三类身份分别保存：逻辑 `runId=run-<leaderChatId>`/roundId 绑定本轮；automation `executionId` 绑定启动记录；Close assignment/report 的 `nativeRunId` 来自该子 worker 的真实 dispatch.runId。不要向 native run-create 提交自选逻辑 ID。不同角色子 worker 可以有不同 nativeRunId；Open A/B 仍只用 bot question/chat answer，没有虚构的 orchestration worker。

execute/reconcile question → 按 leader runbook 在 new-top-level project worktree 启动 child → 从真实回执填写 assign 的逻辑 runId、roundId、issue 或 baseline、role、attempt、questionTaskId、botId、chatId，以及 child 的 taskId/dispatchId/workerId/nativeRunId、testedSha/testedTree → `Invoke-Loop assign assignment.json`（由启动 child 的角色 bot 在 child 仍 active 时立即提交）。runtime 会重新读取 worker-show，验证 active、未撤权、精确项目 worktree/Git 与 question marker，并覆盖保存 nativeBinding；caller 不能指定另一 native Run。

child 完成报告必须保留两个 Run ID 和上述所有精确身份。报告 digest 使用 `scripts/loop/protocol.mjs` 的 `digest(report)`，不是普通 JSON.stringify 的未规范化 hash。由该 child 的实际 pane 通过固定 Orca exe 的原生 argv 发送 `orchestration send --type worker_done --subject 实际主题 --payload JSON --body-file 实际报告文件 --json --full`；单一 JSON 对象包含 `{taskId:report.taskId,dispatchId:report.dispatchId,outcome:"succeeded",protocolVersion:1,verdict:report.verdict,reportDigest:digest(report)}`。JSON.stringify 后作为单一 argv 参数传入（shell:false），body 文件必须是同一个完整 report 对象。不得把 `--payload` 与 `--task-id/--dispatch-id/--outcome` 等 structured flags 混用。安装版 `cli/orchestration/messages/message-payload.js` 的 `getOptionalStructuredMessagePayload` 明确报错 `Use either --payload or structured payload flags, not both.`；单看 help 的参数清单不能推断可组合。verdict 取真实检查结果，不手填 PASS 或伪造 completion。

被该 `worker_done` 唤醒的角色 bot 再以 `{report:完整原对象,messageId:真实worker_done消息ID}` 调用 `Invoke-Loop report report-input.json`，然后回复原问题唤醒 leader；角色 bot 失败或失联时，后续 leader 可从该 assignment 的 nativeRunId inbox 取同一 `worker_done` 补交。runtime 先查已持久 assignment，再查它的 nativeRunId inbox，要求 exact completed/succeeded dispatch、未被 stopped/replaced、同一 native binding、sender、非空 pane 或 process incarnation、payload task/dispatch/outcome/protocol/verdict/digest 全部一致。正常 completed 的 capabilityRevokedAt 只撤销后续写入权，不会阻止读取真实完成回执；active assign 仍拒绝撤权 dispatch。完成回执本身不产生 QA PASS，FAIL/BLOCKED 继续按结构化报告处理；错 Run/attempt/question/SHA/tree、旧轮或冲突重放均拒绝。

Close Dev PASS 的 `testedSha/testedTree` 始终保留 assignment 输入，另带 `feature:{branch,sha,tree}` 表达真实交付。runtime 校验完整 native body/digest 后，在 nativeBinding 指定的登记 worker worktree 只读检查当前 branch/HEAD/commit tree、输入到交付的祖先关系和 GitHub `git/ref/heads/<branch>` 的 exact head。交付必须区别于输入；缺少 feature、冲突/未推送/移动的分支、无关祖先或自报 SHA 均拒绝。验证结果绑定 report digest 与 immutable nativeBinding，`work.feature` 取该交付并清除旧 QA。下一次 close-qa 的 assignment/report 必须精确测试这个 feature SHA/tree；baseline prod 与 test candidate 的目标保持各自契约。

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

初始顺序：init → trigger → claim（Close）或 role-question intents（Open）→ execute role question → assign → report。Open 两报告均 PASS 后，issue-create 输入只有 `{id,kind:"issue-create",roundId,actor:"leader"}`，正文/findings/provenance 由 state 生成；再 execute。最终正文统一以 `gh issue/pr create --body-file -` 通过受控子进程 stdin 传输，不再把正文放进 argv；正文连同 `\n\n` 和 marker 的长度必须 ≤ 65,536 字符，intent 落盘前和 execute 的 gate 都拒绝超限且不得写入/进入 RUNNING。Close 每个 role question 输入需 actor=leader/fromSessionId=本轮实际 leader chat/role/attempt/roundId/issue；所有 worker assignment/report 身份来自真实 dispatch。closed question 的恢复命令仍是 `reconcile`，输入 `{id:原questionIntentId}`，然后新 question 的 attempt 严格加一。

若某个 Open 轮两份报告都已核验，而它的 issue-create 因旧 generator 正文超限仍是从未执行的 `PREPARED`（例如 `round-8b8b14c3-6286-48ba-87d0-364c7f88de6d` 的 `ic-round-8b8b14c3-6286-48ba-87d0-364c7f88de6d-1`），可在原 leader chat 的后续回合（不新开 chat、不重新 launch）用现有 `reconcile` 恢复，该 chat 已有完成回答也不影响。用结构化文件工具写两个输入文件，`expectedKey` 取紧邻 `show` 输出中该 intent 的旧 `key`：

```text
reconcile-prepared.json  {"id":"ic-round-8b8b14c3-6286-48ba-87d0-364c7f88de6d-1","refreshPrepared":true,"expectedKey":"<show 中该 intent 的旧 key>"}
execute-prepared.json    {"id":"ic-round-8b8b14c3-6286-48ba-87d0-364c7f88de6d-1"}
```

然后依次运行 `Invoke-Loop reconcile reconcile-prepared.json` 和 `Invoke-Loop execute execute-prepared.json`。refresh 时 runtime 自己对旧 marker 做完整分页的 `issues?state=all&per_page=100` 查询，caller 提供的 observation 会被原生结果覆盖；只有 marker 零匹配（ABSENT）、状态仍 PREPARED、没有 `startedAt`、本轮尚未记录 issue 时，才在同一个 CAS 事务中按当前 `state.reports`/快照重建 body、key、marker，并在 `preparedRefresh` 保留旧 key/marker/digest 与 ABSENT 证据。PRESENT、分页不完整、RUNNING、UNKNOWN、DONE、startedAt 或第二 issue 槽都会拒绝；同一恢复输入的精确重放是 no-op，不加载凭据也不查询 GitHub。随后的 `execute` 按新 marker 再做一次完整 ABSENT 查询才写入。这条路径不读取 chat 状态，也不接受 `fromSessionId`；它不改动本轮 launch 绑定、round owner 和不可替换的 report/receipt/snapshot。

role question 必须在本轮 leader chat 自己的 shell 里 execute。runtime 只把该 chat 的 `ORCA_AGENT_SESSION_ID`（必须等于 fromSessionId）和 `ORCA_BOT_TOOLS_TOKEN` 交给 `orca orchestration send`，不带 `--from`：Orca 不接受用 `--from orca_session_id:` 声明 chat 身份，而受控子进程环境会去掉其余 ORCA_* 变量。投递确认和 Open 回答都读原生邮箱 `orca orchestration inbox --terminal orca_session_id:<chat> --limit 100 --json --full`，`bot chats` 的 lastAsked/lastSaid 只是 200 字截断预览，不作证据。问题必须是发往该 role chat、来自本轮 leader chat、subject 含 marker 的 question；Open 回答必须是该 role chat 回给 leader chat 的 reply，thread_id 等于问题 messageId，payload.botAnswer.from 等于角色名，正文就是完整 JSON 报告。execute 在 intent 仍为 PREPARED 时先做完本地准备：发送身份、role bot 与 leader chat 核验、提示词（含 GitHub issue 读取）和临时正文文件；任一步失败都不写 RUNNING，execute 非零退出并在 stderr 写明原因，修好后用同一 intent 重跑即可。只有 `orca orchestration send` 本身在 RUNNING 下执行。发送失败或结果不确定时记 UNKNOWN，并把脱敏摘要存进该 intent 的 `sendFailure`（`show` 可见，stderr 同步打印）：失败阶段、退出码或信号、是否超时、耗时；Orca 返回 JSON 错误时另存 error code、截断到 300 字的 message、`orchestrationRequestId` 和 `effectsApplied`，格式不符的 ID 不存、只记入 `invalidFields`。`effectsApplied:false` 也不改变 UNKNOWN；开始 30 分钟后 reconcile 在所有候选 role chat 邮箱中仍完整查无该 marker，才记为终态 ABSENT 并消耗该 attempt，下一次提问 attempt 加一；ABSENT 不能再被确认为已投递。

## 停止 assignment 的原生恢复

`recover` 只恢复进程锁。已经 assign 的 Close worker 必须使用 `recover-assignment`，输入 `{roundId,issue 或 baseline:true,role,attempt,dispatchId}`，所有身份从最新 `show` 的原 assignment 复制。例如恢复 baseline 的 `close-qa:2` 时，用结构化文件工具将对象写为 `recover-assignment.json`；`roundId` 与 `dispatchId` 取 `state.baseline.assignments["close-qa:2"]`，其余为 `baseline:true,role:"close-qa",attempt:2`。然后执行：

```powershell
Invoke-Loop recover-assignment recover-assignment.json
```

drill 使用独立目录时显式调用 `node scripts/loop/runtime.mjs recover-assignment --dir DIR --input recover-assignment.json --expect REV`。输入不接受 caller 自带 observation 作为证明：runtime 自行调用 `worker-show --dispatch 原dispatch --json --full`，验证原 task/nativeRun/assignee、登记项目 worktree、pane/incarnation、原 role chat/question marker、未 handed-on/retry/replaced 的原 resource owner。原 role chat 可以已关闭。native dispatch 必须 failed/stopped、明确撤权并有 terminationReason，worker 为失败/停止状态，full projection 的身份一致且 `liveness.verdict=exited, source=execution_host`，原生 observation 同时为 `status=exited, exactWorker=true`。时间戳、TTL、沉默、timeout、单独 revoked 或 unverifiable 均不足。未对账的 release/rollback/merge 副作用仍阻止恢复。

同一 CAS 中保留旧 assignment 与经过裁剪的原生证据，标记 `INTERRUPTED`，原 question 标记 interrupted；不产生 report、worker_done 或 QA PASS，Issue/baseline 的 owner、stage 和原有目标不变。精确重放 no-op，过期 revision 拒绝，旧 report 不能推进。之后只允许该角色 attempt 严格加一的新 question，新的 native chat 必须区别于被中断的 chat；再按正常 assign/report 路径推进。成功 completed 的 assignment、活动/身份不明/已换主进程及未解决副作用不能被跳过。本 worker 仅验证实现，未对真实 sidecar 执行恢复。

## 后续 PR 与发布阶段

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

`gh issue create --help`、`gh pr create --help`、`gh pr merge --help` 与安装版 Orca send/bot chats/agent read help 已只读核对；本工具的 `--base/--head/--title/--body-file -` 与 `--merge/--match-head-commit` 均来自实际帮助。所有真实 PR、初始化 drill、启用和发布仍由 root 验收，本次只运行 fake/临时目录测试。
