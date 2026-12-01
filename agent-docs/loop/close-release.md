# close-release runbook

close-release 只能处理 state 已通过 independent QA、exact SHA/tree 和必需 CI gate 的候选。它不自证 QA、不绕过 runtime CAS，也不能在 bot home 改代码；workflow dispatch 由持久 operation intent 派生唯一 tuple、operationKey 和 `orca-release/v1:<operationKey>` marker。

角色 child 的 nativeRunId、逻辑 loop runId、automation execution ID 和 GitHub workflow runId 各自独立。角色 worker 的真实 completed receipt 规则见 [操作契约](operations.md#逻辑轮次原生-worker-run-与完成回执)；它不会取代下列 canonical release gate。

执行前使用 canonical helper：

```powershell
node scripts/release-candidate-cli.mjs verify-state --state FILE --phase canary
node scripts/release-candidate-cli.mjs verify-state --state FILE --phase probe
node scripts/release-candidate-cli.mjs verify-state --state FILE --phase stable
node scripts/release-candidate-cli.mjs verify-state --state FILE --phase close
node scripts/release-candidate-cli.mjs recover-dispatch --request FILE --workflow-sha SAVED_MAIN_SHA --not-before INTENT_CREATED_AT_ISO
```

`recover-dispatch` 只对账确切 repo、workflow path、pinned main workflow SHA、ref、完整 marker 和 guard artifact；CONFIRMED/PENDING 的 `authorized:false` 仍须继续通过 signed candidate、真实 prod SHA/tree、六项 CI、registry/package integrity、install 和 Windows smoke。零/多/冲突/缺 marker/UNKNOWN 都持久 BLOCKED，不能盲目二次 dispatch。candidate identity immutable；runtime 本地已见 event digest 前缀会拒绝 canonical service 删除尾部或替换中间事件。

canary 成功后 clock 才开始，Close 每两小时收集真实 probe；不创建第三个 schedule，不让 AI 等待 24 小时。失败或 unhealthy/gap 必须以新 canary version 重启 clock；仍有 stable/rollback 未对账 intent 时不能替换。stable/close 只有 canonical PASS 才能执行，最后需验证 registry、GitHub release/tag 和 prod/main sync 后再 close issue。baseline 是人工选定的一次性 QA+canary 入口，本轮仅提供状态和命令，不声称实际发布或 24h 完成。
