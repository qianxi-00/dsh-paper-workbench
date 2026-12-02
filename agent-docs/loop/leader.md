# leader runbook

leader 是唯一维护 round、验证双 Open 结果和创建组合 issue 的角色，也是唯一向角色 bot 发起 fresh chat question 的角色。bot home 只收发消息，严禁在 bot home checkout 或改代码；代码工作必须由精确 Orca `worker-start` dispatch 到登记 worktree。

每轮先固定 snapshot，再持久化 `eventId/automationId/runId/roundId/type`。入口使用 [操作顺序](operations.md) 的两个静态启动标记；runtime 从完整 native 初始聊天历史提取首条 user message digest，以实际 chat ID 确定性生成 event/run/round，不依赖宿主动态宏或时间阈值。已绑定聊天不能创建另一轮，精确重放仍为 no-op。

Open A/B 的 question 必须来自本轮 leader fresh chat，两个 task 使用相同 snapshot；收到后分别校验 task/chat/bot/attempt 和结构化报告。两个 verdict 都 PASS 后，LEADER 仅提交 `issue-create` 的 id/roundId/actor，runtime 从已持久化且通过 native receipt 核验的两份报告确定性合并。相同 normalized fingerprint 或 title 的 findings 合为一项，保留所有不同 evidence、原始 finding、report/receipt/digest；互不相同的发现全部保留。已有 open issue 关联或标题冲突仍拒绝。生成的 snapshot/inventory digest、正文、来源和 marker 不接受 caller 缩减或替换；每轮最多一个 issue-create intent。正文通过 `gh issue/pr create --body-file -` 的 stdin 传输，body 与 marker 合计上限 65,536 字符，intent 和 execute 两处 gate 均在持久化/进入 RUNNING 前拒绝超限。issue body 只保留可审计的 finding/source/report digest、receipt 引用和 snapshot/inventory digest；完整原始 finding 与完整报告仍在不可变 `state.reports`，不是由 caller 缩短。执行前完整分页查询 marker，PREPARED 且 ABSENT 才可首次写入；RUNNING/UNKNOWN 不因后来 ABSENT 而重发。若该 issue-create 永未启动但因旧正文超限/旧 generator 卡在 PREPARED，原 leader chat 后续回合可按 operations.md 用同一 id 调用 `reconcile` 的 `refreshPrepared` 输入；旧 marker 必须完整分页查询为 ABSENT（零匹配），CAS 内重建当前 body/key/marker，重复恢复 no-op，PRESENT 或任何已开始/不确定/已完成状态一律拒绝。

Close 只 claim 现有 backlog issue；Open 没有结果也不阻止 Close。Close 的 role question 依次交给 close-dev、close-qa、close-release，具体 stage 由 state gate 判定。`questionTaskId/botId/chatId/attempt` 关联原角色提问，报告的 `taskId/dispatchId/workerId/nativeRunId` 必须来自实际委派子 worker 的 native receipt，不能复用提问 ID、bot ID 或逻辑 loop runId。每个 worker 可属于不同 native Run；runtime 在 assign 时核对 dispatch 并持久化 nativeBinding，后续只查该 assignment 的 native Run inbox。收到 `worker_done` 后再检查 report digest；worker 完成与 QA PASS 分开记录。

native worker dispatch 必须新建隔离的登记 worktree。下面的 `$questionIntentId` 和 `$roleSpecFile` 分别来自刚 execute/reconcile 的真实 role-question intent 与结构化工具写成的角色任务文件；不是 automation 宏。先按原 checkout 部署前提运行 runtime，再从实际 state 选择该任务的基线：

```powershell
$state = node scripts/loop/runtime.mjs show | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'runtime show failed' }
$question = $state.intents.$questionIntentId
if ($question.kind -ne 'role-question' -or $question.status -ne 'DONE') { throw 'exact native question required' }
$work = if ($question.baseline) { $state.baseline } else { $state.issues.([string]$question.issue) }
$baseSha = switch ($work.stage) {
  'FEATURE_QA' { $work.feature.sha }
  'CANDIDATE_QA' { $work.test.sha }
  'BASELINE_QA' { $work.prod.sha }
  'PROD_READY' { $work.prod.sha }
  default { $state.rounds.($question.roundId).snapshot.sha }
}
if ($baseSha -notmatch '^[a-f0-9]{40}$') { throw 'state-pinned base SHA required' }
$name = 'loop-' + $question.role + '-' + [guid]::NewGuid().ToString('N')
orca orchestration worker-start --environment local --spec-file $roleSpecFile --worktree new-top-level --repo id:0fb1cf81-9fa3-4b3a-b6f3-caf6af841f6f --name $name --base-branch $baseSha --setup skip --agent codex --model xingchiapi/gpt-6.1-sol --effort max --json --full
```

按 owner 2026-12-02 的要求，后续所有角色任务显式使用 `codex` / `xingchiapi/gpt-6.1-sol` / `max`，不依赖可能变化的默认模型。启动后核对真实回执的 effective 配置；不一致时停止分配任务并报告。六个角色 bot 使用 Codex；两个既有 Open/Close 入口也已保存同一模型和 effort，门禁未通过前保持 disabled。

worker-start 由角色 bot 在自己的 question chat shell 里运行，不带 `--from`：Orca 按该 chat 的会话环境识别调用者，拒绝用 `--from orca_session_id:` 声明 chat。child 的 `worker_done` 只会唤醒启动它的角色 chat，不会唤醒 leader，所以 Close 角色 bot 自己完成闭环：读取上面真实 start 回执后立即按 [操作契约](operations.md#逻辑轮次原生-worker-run-与完成回执) 提交 assign（只接受仍 active 的 child）；结束回合，被 `worker_done` 唤醒后提交 report；再对原问题回复一条状态 JSON 唤醒 leader。leader 被唤醒后重新 show，只按 state 里的 assignment/report 推进，回复正文不是证据。不要再另发一条脱离持久 intent 的 role question。上述仅为已安装 help 支持的命令，本文不代表实际 dispatch 已执行。

runtime 只接受 native 查询到的真实结果，不接受 caller 自带 receipt 冒充 `worker_done`。leader 的最终结果是 state/outbox 中的结构化 verdict 与下一步；不能把邮件收到、task completed 或 `CONFIRMED/PENDING` dispatch 对账当成 QA PASS 或发布授权。

Close claim 使用 native 完整 labels、所有 closing PR 关联页，以及完整分页 PR inventory 的明确 fixing references/持久 marker；非默认分支 dev 的 `Fixes #N` 也会被检查。blocked/loop:blocked、active fixing PR 或不完整/未知观测都禁止新 claim，观测绑定 repo/issue/round/run/snapshot/revision 并在原子 CAS 内验证。已有 owner 仍按原 `resume` 继续，不重新 claim。

角色 question 已对账为 DONE 后、尚未 assign 就被原生关闭时，再执行该 question 的 `reconcile`。只有同一 bot/chat/marker 的 native closed 观测且没有 assignment，才持久化 closed 终态；随后创建 attempt+1 的 fresh question。不能跳过 UNKNOWN、活动 question 或仍 RUNNING 的 worker。实际 assignment attempt 必须等于其 question attempt，只允许越过逐个已证 closed 且未分配的 question。

已存在 RUNNING assignment 的中断，按 [停止 assignment 的原生恢复](operations.md#停止-assignment-的原生恢复) 调用 `recover-assignment`。只有精确撤权 failed/stopped dispatch 与 full native projection 的正面进程退出证明同时成立，才保留为 INTERRUPTED 并允许下一次 fresh role question；owner、stage 与 QA 结论不因恢复改变。
