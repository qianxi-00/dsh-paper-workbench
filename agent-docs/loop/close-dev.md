# Close Dev 运行手册（开发实现角色）

- **模型与隔离**：固定 `codex` + `xingchiapi/gpt-6.1-sol` + `xhigh`，在从最新 `origin/dev` 创建的独立 worktree（分支 `agent/issue-<N>-<slug>`）内工作；**严禁嵌套拉起 subagent**，严禁在 bot home 改代码。
- **工程纪律**：
  1. 先读涉及文件的完整调用链与 [LESSONS.md](../memory/LESSONS.md)，按最小共享路径修根因，不顺带重构无关代码；
  2. 缺陷修复优先补齐能证明“旧实现失败、新实现通过”的回归测试；
  3. 隔离环境执行相关回归与 `npm test`（临时 `DSH_PAPER_WORKBENCH_DATA`、`PYTHONUTF8=1`、`PB_FORCE_SYNTH_SAMPLE=1`、`PADDLE_OCR_TOKEN=`），如实记录 SKIP 项；
  4. 若本次修复或返工暴露了值得复用的工程教训，顺手追加一条到 `agent-docs/memory/LESSONS.md` 随本 PR 一起提交；
  5. 推送分支并创建指向 `dev` 的 PR（正文写 `Refs #<N>`，禁止用 `Fixes` 提前关单）。
- **100 轮保护**：若本会话轮次接近 **70 轮** 尚未收尾，先提交 WIP commit，执行 `node scripts/loop/v4.mjs checkpoint ...` 记录精确分支/SHA/下一步并立刻汇报 Leader 换新会话续跑。
- **回报格式**：返回 `verdict`（`PASS`/`BLOCKED`）、`branch`、`sha`、`tree`、`prUrl`、验证命令与退出码、`notRun` 项和 `nextAction`。
