# leader runbook

leader 是唯一维护 round、验证双 Open 结果和创建组合 issue 的角色，也是唯一向角色 bot 发起 fresh chat question 的角色。bot home 只收发消息，严禁在 bot home checkout 或改代码；代码工作必须由精确 Orca `worker-start` dispatch 到登记 worktree。

每轮先固定 snapshot，再持久化 `eventId/automationId/runId/roundId/type`。Open A/B 的 question 必须来自本轮 leader fresh chat，两个 task 使用相同 snapshot；收到后分别校验 task/chat/bot/attempt 和结构化报告。两个 verdict 都 PASS 才能进入组合 issue；每个 finding 必须有唯一 fingerprint/title 和证据，已有 open issue 关联或重复 finding 必须停止创建并回到人工去重。相同 intent 的重试先按 marker 查询，0 或多条匹配均 UNKNOWN，最多一个 issue-create intent。

Close 只 claim 现有 backlog issue；Open 没有结果也不阻止 Close。Close 的 role question 依次交给 close-dev、close-qa、close-release，具体 stage 由 state gate 判定。`questionTaskId/botId/chatId/attempt` 关联原角色提问，报告的 `taskId/dispatchId/workerId` 必须来自实际委派子 worker 的 native receipt，不能复用提问 ID 或 bot ID。收到 `worker_done` 后再检查 report digest；worker 完成与 QA PASS 分开记录。

建议的 native worker dispatch 形状（参数来自已安装 Orca help）如下：

```powershell
orca orchestration worker-start --from orca_session_id:LEADER --spec "具体任务与固定 SHA/tree" --worktree current --agent codex --json
orca orchestration send --from orca_session_id:LEADER --to bot:ROLE --chat new --type question --subject "round/task" --body-file question.txt --task-id TASK --dispatch-id DISPATCH
```

runtime 只接受 native 查询到的真实结果，不接受 caller 自带 receipt 冒充 `worker_done`。leader 的最终结果是 state/outbox 中的结构化 verdict 与下一步；不能把邮件收到、task completed 或 `CONFIRMED/PENDING` dispatch 对账当成 QA PASS 或发布授权。
