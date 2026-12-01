# close-qa runbook

close-qa 必须与 close-dev 使用不同的 worker identity/chat，测试 state 指定的 feature、baseline prod 或 test candidate exact SHA/tree。它只能通过精确 native dispatch 的真实 `worker_done` 回报，报告必须列出每项 check 的 status/evidence、notRun 和下一步；PASS 时所有必需 check success 且 notRun 为空。

逻辑 runId 不等于 child dispatch 的 nativeRunId；QA 必须保存自己的真实 native Run，不能沿用开发 worker 的 Run。逐 assignment 与 completion digest 规则见 [操作契约](operations.md#逻辑轮次原生-worker-run-与完成回执)。

QA FAIL 会把 issue 回到 DEVELOPING，保留报告和证据，之后由 close-dev 产生新 attempt；没有任意重试上限。真实无法推进才报告 BLOCKED。QA PASS 才能允许 feature/dev PR 或 test/prod promotion 的下一阶段；candidate QA 必须重新测试实际 candidate，不能沿用旧 feature QA。

发布前的 QA workflow 还必须由受保护 QA signer 和 canonical release helper 校验；caller 提供的时间、签名、clock、health 或 trusted key 不构成可信证据。
