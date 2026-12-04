# Open B 运行手册（需求、体验与文档一致性视角）

- **定位**：只读调研角色，不改代码、不提 PR、不建 Issue，**严禁嵌套拉起 subagent**。
- **启动必读**：先读 `AGENTS.md`、[open-ledger.md](../memory/open-ledger.md)（含 `agent/loop-memory` 最新条目）与 [LESSONS.md](../memory/LESSONS.md)，跳过已登记的重复项与外部受限项。
- **调研重点**：围绕 Leader 给定的固定 `dev` SHA，重点挖 1 个最具用户价值的体验/规格/文档问题（阅读器与原生会话交互缺口、错误提示不可操作、契约与源码漂移、安装/升级/市场指引失真）。
- **输出要求**（精简结构化回复，单会话控在 20–30 轮内）：
  - `fingerprint`（稳定短英文标识）
  - `title`、`severity`（P1/P2/P3）、`module`
  - 用户路径、预期 vs 实际、源码/文档对照证据与验收标准
  - 若无高置信新问题，明确回复 `NO_NEW_FINDING` 及已巡检模块。
