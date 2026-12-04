# 项目状态与证据快照

核查日期：2026-12-04（Asia/Shanghai）。本页记录当前工程基线、已验证能力与尚未验收边界，不是远端状态的实时镜像；动手前仍应核对实时 Git 与 GitHub 状态。

## 1. 仓库与版本基线

- **公开仓库**：[qianxi-00/dsh-paper-workbench](https://github.com/qianxi-00/dsh-paper-workbench)（默认分支 `main`）。
- **包版本**：`dev` 分支 `package.json` 已为 **`1.3.0`**；已公开发布的 GitHub Release 与 npm `latest` 仍为 **`1.2.0`**（尚未执行首个 `1.3.0-canary.N` 灰度）。
- **已验证的发布基础设施**：
  - GitHub 四核心分支保护（PR-required + 6 项 strict CI checks）；
  - 受保护环境 `release-qa`（含 `RELEASE_QA_PRIVATE_KEY`）、`release`（含 `RELEASE_PRIVATE_KEY`、`RELEASE_KEY_ID`）、仓库 secret `NPM_TOKEN`、仓库变量 `RELEASE_TRUSTED_KEYS` 均已就绪；
  - `qianxi-00/awesome-dsh-plugin` fork 已存在；v1.2.0 的 Awesome 更新 PR [#17123](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/17123) 已于 2026-11-20 合并。

## 2. Loop v4 轻量闭环改造（2026-12-04）

针对旧 Loop v3 重状态机（1,576 行 CAS/intent/reconcile/digest 仪式导致单轮消耗高、marker/digest 易卡死及 28 个 worktree 堆积）与星驰上游限制，已完成以下改造：

- **轻量引擎瘦身**：[scripts/loop/v4.mjs](../../scripts/loop/v4.mjs)、[cleanup.mjs](../../scripts/loop/cleanup.mjs)、[market.mjs](../../scripts/loop/market.mjs) 与 [env.mjs](../../scripts/loop/env.mjs) 取代旧 v3 仪式模块，保留受控发布接缝（`release-candidate-cli.mjs`）与 14 项 magpie 白名单。
- **6 Bot 与并发/思考锁定**：复用现有 6 Bot 槽位，统一锁定 `codex` + `xingchiapi/gpt-6.1-sol` + **`xhigh`**，总并发硬限 **≤ 6**（保护上游 10 并发），禁止嵌套拉起 subagent；旧 3 个废弃自动化已删除，仅保留 Open/Close 两个定时入口（演练验收前保持 `disabled`）。
- **100 轮上限双保险**：已为本机 `billion-context` 显式配置 `xingchiapi/gpt-6.1-sol` 的 `200000` 积极折叠窗口与 3 个备用摘要模型（已通过 `/__bili/config` 验证热加载生效），并配合 `v4.mjs checkpoint` 70 轮自动交接兜底。
- **工作记忆与自动清理**：建立 [open-ledger.md](open-ledger.md)（Open 防重账本，走 `agent/loop-memory` 滚动分支每日合入 `dev`）与 [LESSONS.md](LESSONS.md)（Close 教训库，随业务 PR 合入 `dev`，`Seen ≥ 3` 晋升写入 `AGENTS.md`）；Close 合并后自动清理已合并 Loop worktree/分支（带未合并与脏改动防误删红线）。
- **Actions 清理修复**：[scripts/cleanup-actions.mjs](../../scripts/cleanup-actions.mjs) 新增 14 天 `main` 上 `workflow_dispatch` Release 链路保留规则，待随 `v1.3.0` 合入 `main` 正式激活定时清理。

## 3. 尚未真实验收的边界

以下仍待真实环境/流程闭环验证，不可由离线夹具通过替代：
- **首个 `v1.3.0` 全链路发布**：存量收口合入 `dev → test`（QA 复验）`→ prod`（6 矩阵 CI）`→ release.yml (qa → canary → 真实 24h 探针 → stable → main → verify-close)` → Awesome DSH Plugin `v1.3.0` PR 尚未完成。
- **外部真机与质量评测**：真实 DSH Desktop 原生会话/上传回执、真实付费 OCR、真实 Obsidian Vault、真实 PG/MySQL 服务与复杂论文 [人工 gold](../../docs/quality/README.md) 评测仍未验收。
- **定时入口启用**：Open/Close 两个自动化保持 `disabled`，须在 `v1.3.0` 闭环及单轮手动演练确认无误后再启用。

## 4. 业务存量收口（2026-12-04）

八个业务 PR #20/#24/#25/#43/#44/#50/#62/#63 已合入 dev；过时 #40/#80 已关闭。补充修复与清理的提交、命令、退出码和交付边界见[执行记录](../tasks/2026-12-04-v130-backlog-cleanup.md)，远端交付状态以 [PR #82](https://github.com/qianxi-00/dsh-paper-workbench/pull/82) 及其 Checks 为准。

- **配置并发**：GitHub #8 的 `d6cc460` 已整合；共享队列和两个设置 API 锁内规范化，定向回归 exit 0。
- **多 raw 页身份**：主要修复已由 #10 合入；本次整合 `866f685` 的 `layout.refill` RPC 回归，并与 #20 的表格 input 身份回归一起通过。
- **arXiv 限流**：整合 `223e329` 的串行礼貌队列和退避，429 恢复、永久错误不重试及重试后游标回归 exit 0；尚未发布稳定版。
- **VL 补页取消**：submit/poll/fetch 三处透传调用方 signal，新增回归由 3 FAIL 转为全脚本 16 PASS / 0 FAIL。真实云端取消未验收。

Loop v4 合入前的本次隔离全套 `npm test`（含 posttest）exit 0、753 秒；随后同步 `dev@7ddd020` 的 v4 测试入口，只补回配置并发回归并保留本页上游状态段落。重新集成后的全套和六项 CI 需单独核对，不沿用旧基线证据。
