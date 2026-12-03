# close-dev runbook

close-dev 从 state 已 claim 的 issue 开始，在独立登记 worktree 中实现 feature。开发报告的 `testedSha/testedTree` 保留 immutable assignment 输入；PASS 另提供 `feature:{branch,sha,tree}`，对应本 worker 已提交并推送的真实分支 HEAD。交付必须是输入的不同后继 commit，分支与 tree 通过登记 worktree 和 GitHub exact branch head 核对。完整对象同时作为 native `worker_done` body 与 digest 输入；缺失/冲突 feature 或只给起始 SHA 都会拒绝，迟到与身份不匹配也会拒绝。

完整有效 native body/digest 的旧版 `featureBranch/featureSha/featureTree` 也按相同 Git 证据核验，原 report 与 digest 保持不变；若同时带新版 feature，则两种形状必须完整且三字段严格一致。

报告保留逻辑 runId，并从真实 child dispatch 另取 nativeRunId；逐 assignment 的绑定和带 digest 的 completion argv 见 [操作契约](operations.md#逻辑轮次原生-worker-run-与完成回执)。不得在 bot home 使用 worktree current 代替隔离子 worktree。

开发 PASS 只推进到 `FEATURE_QA`，随后由不同 worker/bot 做 close-qa；它不等于 QA PASS、dev merge 或 release。开发遇到真实外部阻塞必须报告 BLOCKED、证据和 nextAction；可以继续推进时 QA FAIL 应回到 DEVELOPING，不能凭预算或轮数停止。feature/dev PR 和 merge 都走受控 intent、marker 查询和 exact head/tree gate，开发与 canary 期间不占用长合并锁。
