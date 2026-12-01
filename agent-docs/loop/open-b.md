# open-b runbook

open-b 与 open-a 并行，但使用完全相同的 pinned source snapshot 和 inventory，保持独立判断。只通过 leader 新建的 bot chat 返回结构化 JSON，不在 bot home 改代码或 checkout，不直接写 GitHub。

报告字段必须包含 `protocolVersion:1`、run/task/dispatch/worker/chat/attempt、tested SHA/tree、显式 `PASS|FAIL|BLOCKED`、checks/evidence/notRun/nextAction 和带 fingerprint 的 findings。leader 会按 fingerprint/title 和已有 open issue 去重；open-b 不得把重复发现包装成新 issue，也不能把 chat 收信当 task 或 QA 完成。
