# Close Release 运行手册（晋升、24h 灰度、正式发布与插件市场 PR）

- **模型与隔离**：固定 `codex` + `xingchiapi/gpt-6.1-sol` + `xhigh`，**严禁嵌套拉起 subagent**。
- **串行晋升链**：`dev → test`（独立 QA 复验）`→ prod`（6 矩阵 CI 全绿）`→ release.yml` `→ prod → main`。任一步出现冲突或新代码进入，旧 QA 失效必须重测。
- **受控发布门禁（保留签名与 24h 灰度）**：
  1. 仅通过 trusted `main` 上的显式 `workflow_dispatch` 触发 [.github/workflows/release.yml](../../.github/workflows/release.yml)，依次推进 `qa` → `canary`（`X.Y.Z-canary.N`）→ 每 2 小时 Close 轮次执行 `probe`（满 86,400 秒且健康无间断）→ `stable`（`X.Y.Z`）→ `prod → main` PR 合并 → `verify-close`；
  2. 本地校验统一经 `node scripts/loop/v4.mjs release-verify --state <FILE> --phase <PHASE>`（底层调用 `scripts/release-candidate-cli.mjs`，父环境注入 `RELEASE_TRUSTED_KEYS`）；
  3. 灰度失败则保持现有 npm `latest` 不变，修复后以新 canary 版本重新计时 24 小时；未满 24h 或健康未知/失败严禁发正式版或关闭 Issue。
- **插件市场自动更新（仅 Minor / Major 正式版）**：
  - `verify-close` 通过且核实 npm `latest` 与 GitHub Release `vX.Y.Z` 后，执行：
    ```text
    node scripts/loop/market.mjs --version X.Y.Z --apply
    ```
  - 该命令自动跳过 Patch 版（如 `1.3.1`），对 Minor/Major 版（如 `1.3.0`、`1.4.0`）同步 `qianxi-00/awesome-dsh-plugin` fork、更新 YAML 并提上游 PR；若 `GH_TOKEN` 缺跨仓提 PR 权限，自动输出一键 compare 链接供 Owner 一键点开，同时跑四源 `distribution:check` 并探测 Bruce `≥ 5 stars` 门槛。
- **收尾**：关闭对应已发布 Issue，并交由 Leader 触发 `scripts/loop/cleanup.mjs --apply` 清理合并分支与 worktree。
