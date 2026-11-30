# close-dev runbook

close-dev 从 state 已 claim 的 issue 开始，在独立登记 worktree 中实现 feature。开发报告必须绑定实际 feature SHA/tree，并由精确 dispatch 发送真实 `worker_done`；状态工具会拒绝迟到、重复、run/attempt/SHA/tree 不匹配报告。

开发 PASS 只推进到 `FEATURE_QA`，随后由不同 worker/bot 做 close-qa；它不等于 QA PASS、dev merge 或 release。开发遇到真实外部阻塞必须报告 BLOCKED、证据和 nextAction；可以继续推进时 QA FAIL 应回到 DEVELOPING，不能凭预算或轮数停止。feature/dev PR 和 merge 都走受控 intent、marker 查询和 exact head/tree gate，开发与 canary 期间不占用长合并锁。
