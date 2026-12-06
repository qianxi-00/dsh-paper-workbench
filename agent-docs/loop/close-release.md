# Close Release 运行手册（Loop v4.1 晋升、分级灰度、正式发布与市场 PR）

- **模型与隔离**：固定 `codex` + `xingchiapi/gpt-6.1-sol` + `xhigh`，**严禁嵌套拉起 subagent**。
- **发布列车规划与版本边界**：
  - 仅在无在途 canary 且 `dev` 全绿时，由 `node scripts/loop/v4.mjs release-plan --current <X.Y.Z> ...` 决定本轮列车级别（`none` / `patch` / `minor`）；
  - **`package.json` 版本号与 `CHANGELOG.md` 仅在发布列车调度时更新**，不在日常 Close PR 中修改。
- **串行晋升链**：`dev → test`（独立 QA 复验）`→ prod`（6 矩阵 CI 全绿）`→ release.yml` `→ prod → main`。任一步出现冲突、`dev` 变红或新代码进入，旧 QA 失效必须重测。
- **分级受控灰度门禁（保留签名与证据链）**：
  1. 仅通过 trusted `main` 上的显式 `workflow_dispatch` 触发 [.github/workflows/release.yml](../../.github/workflows/release.yml)，依次推进 `qa` → `canary`（`X.Y.Z-canary.N`）→ 由每小时 `:00` `loop-close` 轮次执行 `probe` → `stable`（`X.Y.Z`）→ `prod → main` PR 合并 → `verify-close`：
     - **Patch（`1.3.x`）**：无 `feat:`、自上次 Minor 累计 `< 5` 个 Patch 且无 `release:minor` 标签 → 观察 **2 小时**，探针最大间隔 **`75m`**，正式发布后**跳过**插件市场 PR；
     - **Minor（`1.4.0`）**：满足任一条件（提交含 `feat:`、累计 `>= 5` 个 Patch、或含 `release:minor` 标签）→ 观察 **24 小时**，探针最大间隔 **`135m`**，正式发布后自动提市场 PR；
  2. 本地校验统一经 `node scripts/loop/v4.mjs release-verify --state <FILE> --phase <PHASE>`（底层调用 `scripts/release-candidate-cli.mjs`，父环境注入 `RELEASE_TRUSTED_KEYS`）；
  3. **发布熔断红线**：若 `release.yml`、canary 探针、healthcheck 或 `NPM_TOKEN` 任一失败，**立即暂停发布并置顶告警，保持现有 npm `latest` 不变**；严禁未满观察窗口或健康未知/失败时发正式版或关闭 Issue。
- **插件市场自动更新（仅 Minor / Major 正式版）**：
  - `verify-close` 通过且核实 npm `latest` 与 GitHub Release `vX.Y.Z` 后，执行：
    ```text
    node scripts/loop/market.mjs --version X.Y.Z --apply
    ```
  - 自动跳过 Patch 版，对 Minor/Major 版同步 `qianxi-00/awesome-dsh-plugin` fork、更新 YAML 并提上游 PR（缺跨仓权限退化为输出 compare URL），同时跑四源 `distribution:check` 并探测 Bruce `≥ 5 stars` 门槛。
- **两阶段关单与收尾**：仅在 `stable` + `prod → main` + `verify-close` 全绿后关闭对应带 `fixed-in-dev` 标签的 Issue，并交由 Leader 执行 `scripts/loop/cleanup.mjs --apply`。Windows 下访问远端遇代理抖动使用 `$env:GODEBUG='http2client=0'`、`git -c http.sslBackend=openssl` 并重试 3–5 次。
