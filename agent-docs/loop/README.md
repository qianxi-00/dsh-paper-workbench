# Orca Loop v4 轻量工程闭环指南

本目录是 `dsh-paper-workbench` 的 **Loop v4** 运行规范（2026-12-04 重构，取代旧版重仪式 Loop v3）。设计原则：**以 GitHub Issue / PR / CI 为业务真相源，本机工具只保留最小硬护栏**，让单角色会话控制在 20–40 轮内稳定闭环。

## 1. 固定拓扑与硬约束

- **目标仓库**：`github:qianxi-00/dsh-paper-workbench`（Orca repoId `0fb1cf81-9fa3-4b3a-b6f3-caf6af841f6f`），忽略隐藏的旧嵌套重复 repo。
- **6 个现有 Bot 槽位（职责严格分离）**：
  | 角色 | Orca Bot 名 | Bot ID | 核心职责 |
  | --- | --- | --- | --- |
  | Leader | `leader` | `a48e792a-ea6e-4e95-b1df-94d41693a724` | 启动并发检查、派发与汇总、防重记账（`open-ledger.md`/`LESSONS.md`）、Close 合并后自动清理与中文汇报 |
  | Open A | `open-a` | `f933d449-c7ac-4dea-9a15-13f5fa76f682` | 只读测试/可靠性视角：复现 Bug、边界条件、并发/恢复/安全回归 |
  | Open B | `open-b` | `27c9d588-01f7-4e4f-849a-60d176babe0f` | 只读需求/体验视角：用户流程、规格缺口、文档漂移、市场与安装体验 |
  | Close Dev | `close` | `cffc9f8c-1bf2-49b7-944a-3e95f91a6a47` | 在独立 worktree（`agent/...`）修根因、写可复现回归、提交 PR 并附带 Close 教训 |
  | Close QA | `close-qa` | `a322e28f-d6c6-4f60-b2ed-ca4d9dc70b2a` | 在独立 worktree 独立验收 exact SHA/tree、CI 6 矩阵与核心流程，给出明确 `PASS`/`FAIL`/`BLOCKED` |
  | Close Release | `close-release` | `9e1d7b00-520f-4b43-81c3-10fcbdd271ba` | `dev→test→prod→main` 晋升、调用受信 `release.yml`（24h canary→stable）、Minor/Major 自动向插件市场提 PR |
- **统一模型与思考深度**：全部 6 Bot、Automation 及子 worker 统一锁定 `codex` + `xingchiapi/gpt-6.1-sol` + **`xhigh`**。
- **并发硬顶（保护上游 10 并发上限）**：Loop 总并发会话硬限 **≤ 6**（留 4 槽给人工日常对话与重试）；**所有角色严禁嵌套拉起 subagent**。
- **定时双入口（`0 */2 * * *` `Asia/Shanghai`）**：
  - Open：`fa4aaefb-1cdf-44d3-ac9a-1aecdf165e2f`
  - Close：`829dcef9-488b-4e54-95d4-63b7e03112a7`
  - 每次触发新开 `leader` 会话（`--runs-in new`），绝不复用旧长会话。

## 2. 100 轮对话上限双保险

1. **代理层积极折叠**：`billion-context` 已为 `xingchiapi/gpt-6.1-sol` 显式配置 `200000` 折叠窗口与 3 个备用摘要模型（`workbuddy-ai` / `opencode-go` / `auto` 的 `deepseek-v4.1-flash`），优先在单会话内折叠早期轮次。
2. **引擎层 Checkpoint 换会话接力**：任何角色单次会话超过 **70 轮** 或遇到上游 `400` 100 轮限制时，立刻执行 `node scripts/loop/v4.mjs checkpoint ...` 把当前 `branch`/`sha`/`stage`/`summary`/`nextStep` 写入 sidecar 与 `<worktree>/.loop-checkpoint.json`，结束当前会话并由 Leader 新开 `xhigh` 会话无缝续跑。

## 3. 轻量 CLI 入口（取代旧 v3 18 命令仪式）

```text
node scripts/loop/v4.mjs status [--dir DIR]
node scripts/loop/v4.mjs guard --role ROLE --round R --session ID [--release]
node scripts/loop/v4.mjs claim --issue N --round R [--branch B] [--worktree W]
node scripts/loop/v4.mjs unclaim --issue N [--status DONE|RELEASED|BLOCKED] [--reason TEXT]
node scripts/loop/v4.mjs checkpoint --key K --role ROLE --stage S --summary TEXT --next TEXT [--issue N] [--branch B] [--sha SHA] [--worktree W] [--turns N]
node scripts/loop/v4.mjs dedupe --fingerprint FP --title T [--issue N] [--round R]
node scripts/loop/v4.mjs env-check
node scripts/loop/v4.mjs release-verify --state FILE --phase canary|probe|stable|close

node scripts/loop/cleanup.mjs [--repo-root PATH] [--apply] [--no-remote] [--branch B]
node scripts/loop/market.mjs --version X.Y.Z [--apply] [--force-patch]
```

默认轻量状态目录为 `~/loop/dsh-paper-workbench/v4`（测试必须传临时 `--dir`，严禁污染真实状态目录）。

## 4. 工作记忆与自动清理规则

- **工作记忆**：Open 读写 [open-ledger.md](../memory/open-ledger.md)（写入固定滚动分支 `agent/loop-memory`，每日由 Leader 汇总合入一次 `dev`）；Close 教训写入 [LESSONS.md](../memory/LESSONS.md)（随业务 PR 合入 `dev`，同一根因累计 ≥ 3 次晋升入根 [AGENTS.md](../../AGENTS.md)）。
- **自动清理红线**：Close PR 合并后，Leader 立即运行 `node scripts/loop/cleanup.mjs --apply` 清理已合并 Loop worktree、本地/远端分支并回收退出态 worker；每日顺带巡检扫尾。**红线：未合并分支、非 Loop 前缀分支、活跃 worker 占用目录、或含未提交源码改动的脏 worktree 绝不硬删，自动跳过并在中文汇报中置顶告警。**

## 5. 发布与插件市场接缝

- 发布核心门禁继续由受保护的 [release.yml](../../.github/workflows/release.yml) 与 [release-candidate-cli.mjs](../../scripts/release-candidate-cli.mjs) 守护（`release-qa` / `release` 双环境签名 + 6 矩阵 CI + 24h canary 探针 + 不可变 tag/integrity）。
- 仅 **Minor / Major 正式版**（如 `1.3.0`、`1.4.0`、`2.0.0`；Patch 默认跳过）在 `stable` + `main` 同步核验后，由 `close-release` 执行 `node scripts/loop/market.mjs --version X.Y.Z --apply`：自动向 **Awesome DSH Plugin** 提更新 PR（若 `GH_TOKEN` 缺跨仓提 PR 权限，自动退化为推送 fork 分支并输出一键 compare URL），同时跑 `distribution:check` 四源校验与 Bruce ≥ 5 stars 探测。
