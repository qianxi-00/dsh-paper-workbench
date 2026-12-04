# Loop v4 运维与常用命令速查

## 1. 日常状态与并发检查
```powershell
node scripts/loop/v4.mjs status
node scripts/loop/v4.mjs env-check
```

## 2. 100 轮上限双保险核查
- 代理热配置：`C:\Users\15146\.config\billion-context\billion-context.json`（`xingchiapi/gpt-6.1-sol` 设为 `200000` 窗口 + 3 个备用摘要模型）。
- 实时状态确认：
  ```powershell
  curl -s --noproxy 127.0.0.1 http://127.0.0.1:8787/__bili/stats
  ```
- 若长会话接近 70 轮或撞上游 `400` 限制，用 `checkpoint` 落盘并新开 `xhigh` 会话接力：
  ```powershell
  node scripts/loop/v4.mjs checkpoint --key issue-8 --issue 8 --role close-dev --stage FEATURE_QA --branch agent/fix-config-patch-race --sha <SHA> --worktree <PATH> --turns 70 --summary "..." --next "..."
  ```

## 3. 自动清理（支持先 dry-run 再 apply）
```powershell
node scripts/loop/cleanup.mjs --repo-root "C:/Users/15146/Job Coding/dsh-paper-workbench"
node scripts/loop/cleanup.mjs --repo-root "C:/Users/15146/Job Coding/dsh-paper-workbench" --apply
```
> 安全红线：未合并分支、非 Loop 前缀分支、活跃 worker 占用目录和含未提交源码改动的脏 worktree 均会被自动跳过并列在 `plan.skippedDirty` / `plan.skippedUnmerged` 中告警。

## 4. 发版后插件市场 PR 与四源检查
```powershell
node scripts/loop/market.mjs --version 1.3.0
node scripts/loop/market.mjs --version 1.3.0 --apply
npm run distribution:check
```

## 5. 定时入口管理（均指向 `leader`，锁定 `codex` / `xingchiapi/gpt-6.1-sol` / `xhigh`）
- Open Automation：`fa4aaefb-1cdf-44d3-ac9a-1aecdf165e2f`（`0 */2 * * *` `Asia/Shanghai`）
- Close Automation：`829dcef9-488b-4e54-95d4-63b7e03112a7`（`0 */2 * * *` `Asia/Shanghai`）
- 仅在 `v1.3.0` 闭环及单轮手动演练验收通过后，再由 `orca automations edit <id> --enable` 启用。
