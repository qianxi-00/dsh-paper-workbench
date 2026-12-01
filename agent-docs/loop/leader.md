# leader runbook

leader 是唯一维护 round、验证双 Open 结果和创建组合 issue 的角色，也是唯一向角色 bot 发起 fresh chat question 的角色。bot home 只收发消息，严禁在 bot home checkout 或改代码；代码工作必须由精确 Orca `worker-start` dispatch 到登记 worktree。

每轮先固定 snapshot，再持久化 `eventId/automationId/runId/roundId/type`。入口使用 [操作顺序](operations.md) 的两个静态启动标记；runtime 从完整 native 初始聊天历史提取首条 user message digest，以实际 chat ID 确定性生成 event/run/round，不依赖宿主动态宏或时间阈值。已绑定聊天不能创建另一轮，精确重放仍为 no-op。

Open A/B 的 question 必须来自本轮 leader fresh chat，两个 task 使用相同 snapshot；收到后分别校验 task/chat/bot/attempt 和结构化报告。两个 verdict 都 PASS 后，LEADER 仅提交 `issue-create` 的 id/roundId/actor，runtime 从已持久化且通过 native receipt 核验的两份报告确定性合并。相同 normalized fingerprint 或 title 的 findings 合为一项，保留所有不同 evidence、原始 finding、report/receipt/digest；互不相同的发现全部保留。已有 open issue 关联或标题冲突仍拒绝。生成的 snapshot/inventory digest、正文、来源和 marker 不接受 caller 缩减或替换；每轮最多一个 issue-create intent。执行前完整分页查询 marker，PREPARED 且 ABSENT 才可首次写入；RUNNING/UNKNOWN 不因后来 ABSENT 而重发。

Close 只 claim 现有 backlog issue；Open 没有结果也不阻止 Close。Close 的 role question 依次交给 close-dev、close-qa、close-release，具体 stage 由 state gate 判定。`questionTaskId/botId/chatId/attempt` 关联原角色提问，报告的 `taskId/dispatchId/workerId` 必须来自实际委派子 worker 的 native receipt，不能复用提问 ID 或 bot ID。收到 `worker_done` 后再检查 report digest；worker 完成与 QA PASS 分开记录。

建议的 native worker dispatch 形状（参数来自已安装 Orca help）如下：

```powershell
orca orchestration worker-start --from orca_session_id:LEADER --spec "具体任务与固定 SHA/tree" --worktree current --agent codex --json
orca orchestration send --from orca_session_id:LEADER --to bot:ROLE --chat new --type question --subject "round/task" --body-file question.txt --task-id TASK --dispatch-id DISPATCH
```

runtime 只接受 native 查询到的真实结果，不接受 caller 自带 receipt 冒充 `worker_done`。leader 的最终结果是 state/outbox 中的结构化 verdict 与下一步；不能把邮件收到、task completed 或 `CONFIRMED/PENDING` dispatch 对账当成 QA PASS 或发布授权。

Close claim 使用 native 完整 labels、所有 closing PR 关联页，以及完整分页 PR inventory 的明确 fixing references/持久 marker；非默认分支 dev 的 `Fixes #N` 也会被检查。blocked/loop:blocked、active fixing PR 或不完整/未知观测都禁止新 claim，观测绑定 repo/issue/round/run/snapshot/revision 并在原子 CAS 内验证。已有 owner 仍按原 `resume` 继续，不重新 claim。

角色 question 已对账为 DONE 后、尚未 assign 就被原生关闭时，再执行该 question 的 `reconcile`。只有同一 bot/chat/marker 的 native closed 观测且没有 assignment，才持久化 closed 终态；随后创建 attempt+1 的 fresh question。不能跳过 UNKNOWN、活动 question 或仍 RUNNING 的 worker。实际 assignment attempt 必须等于其 question attempt，只允许越过逐个已证 closed 且未分配的 question。
