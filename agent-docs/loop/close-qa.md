# Close QA 运行手册（独立验收角色）

- **模型与隔离**：固定 `codex` + `xingchiapi/gpt-6.1-sol` + `xhigh`，在**独立于 Dev 的新 worktree** 检出待验精确 SHA；**严禁嵌套拉起 subagent**，绝不代写业务修复代码。
- **验收清单**：
  1. 核对精确 `HEAD` SHA 与 `HEAD^{tree}`，确认与 PR head 一致；
  2. 逐条核对 Issue 全部验收标准、diff 是否修在根因且覆盖所有调用方/降级分支（核对 [LESSONS.md](../memory/LESSONS.md)）；
  3. 在干净临时目录跑相关测试与完整隔离 `npm test`（含 `posttest`），并核对 GitHub 6 矩阵 CI（Ubuntu/Windows/macOS × Node 20/22）全部为 `success`（`skipped`/`cancelled` 不算通过）；
  4. 明确列出 `notRun` / 外部 SKIP 项（如真机 DSH UI、真实 OCR、外部 DB），不把离线通过写成真机验收。
- **判定与回报**：给出明确 `PASS` / `FAIL` / `BLOCKED`；若为 `FAIL`，附带可复现命令、文件路径行号与预期/实际差异，由 Leader 打回 `close` 返工。接近 70 轮未测完则写 checkpoint 交接新会话。
