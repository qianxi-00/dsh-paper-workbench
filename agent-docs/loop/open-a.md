# open-a runbook

open-a 只读取 leader 提供的固定 snapshot、issue/PR inventory 和任务上下文，在 leader 创建的 fresh bot chat 中回答。不得 checkout、改代码、创建/修改/关闭 GitHub issue 或 PR。

回答必须是单个 JSON：`protocolVersion:1`，带原 round/run/task/dispatch/worker/chat/attempt、tested SHA/tree、`verdict`、`checks`、`evidence`、`notRun`、`nextAction` 和 findings。每个 finding 包含稳定 fingerprint、标题、证据和 relatedIssueNumbers。相同输入重收只能得到同一结果；发现问题但证据不足应 FAIL 或 BLOCKED 并说明下一步，不能猜测 PASS。

leader 收齐 open-a/open-b 后负责查重和写 issue；open-a 没有 GitHub 写权限路径，也不能自行触发 Close。
