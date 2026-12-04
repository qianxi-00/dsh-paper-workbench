# Open 探索防重账本（Open Ledger）

本文件由 `leader` 在每轮 Open 结束时更新，供 `open-a`（测试/可靠性视角）和 `open-b`（需求/体验/文档视角）启动前必读，防止反复提交重复或已决策不修的问题。

- **同步机制**：每轮 Open 先写入固定滚动分支 `agent/loop-memory`（下一轮启动时同时读取 `dev` 与 `agent/loop-memory` 确保即时防重），由 `leader` 每日汇总提一次 PR 合入 `dev`，避免刷爆 6 矩阵 CI。
- **记录格式**：每条包含指纹（`fingerprint`）、状态（`OPEN` / `MERGED` / `WONTFIX` / `DUPLICATE`）、关联 Issue/PR、简述与复核日期。

## 活跃与近期已处理指纹

| 指纹 (`fingerprint`) | 状态 | 关联 | 摘要与边界 | 更新日期 |
| --- | --- | --- | --- | --- |
| `layout-multi-batch-raw-replay-identity` | MERGED | #7 / PR #10 | 多批 OCR 回填页身份丢失与 ir-5 离线回放修复已合入 `dev`，待 `v1.3.0` 正式发版后关单 | 2026-12-04 |
| `config-concurrent-patch-race` | MERGED/QA | #8 | 并发配置保存互相覆盖，修复分支 `agent/fix-config-patch-race` 已收口进 `v1.3.0` 批次 | 2026-12-04 |
| `baseline-prod-vl-cancel-signal-not-forwarded` | FIXING | #11 / #12 | 启用 VL 补页时 `lib/layout.js` 未透传 `AbortSignal`，已纳入 `v1.3.0` 收口修复 | 2026-12-04 |
| `release-semver-build-metadata-hyphen` | MERGED | #55 | `scripts/release-candidate.mjs` 已按 SemVer 正确区分 prerelease 与 `+build-meta` | 2026-12-04 |
| `actions-retention-workflow-dispatch-release` | FIXED | Loop v4 | `scripts/cleanup-actions.mjs` 已增加 14 天 `workflow_dispatch` Release 保留窗口，待随 `v1.3.0` 合入 `main` 生效 | 2026-12-04 |
| `loop-open-round-8b8b14c3-7-findings` | OPEN | #78 | 2026-12-02 组合 Open 报告（7 项发现），重复发现直接补充证据至 #78，勿重复开单 | 2026-12-04 |
| `reader-annotation-mutation-stale-response-cross-paper` | OPEN | [#87](https://github.com/qianxi-00/dsh-paper-workbench/issues/87) | A 的标注保存迟到响应覆盖 B 的列表；编辑错位卡片后将 A 标注实际写入 B。固定 dev `9d414a9`，隔离 DOM/VM + 真实本地标注 API 复现及正常时序对照通过；真实浏览器/宿主待验 | 2026-12-04 |

## 已知外部限制 / 不重复开单（WONTFIX / EXTERNAL）

| 主题 | 原因 | 复核条件 |
| --- | --- | --- |
| Scout 市场未收录 | 上游缺少无 `engines.dsh` 范围 bundle 的纳入策略，且当前 token 无跨仓提 PR 权限；不得伪造 peer 依赖或 `*` | 上游维护者明确策略或在真机验证精确宿主范围后 |
| Bruce 市场缺 `packages.json` 映射 | 上游门槛为 `≥ 5 stars` + 90 天内 push；`scripts/loop/market.mjs` 会在达标时自动提醒 | 仓库 star 数达到 5 后 |
| 无真机环境时的 OCR / Obsidian / 真实 PDF SKIP | 隔离测试不含付费 OCR token、个人 Vault 与真实大体积论文 PDF，属预期 SKIP | 仅在有真实凭据/真机专项验收时评估 |

## 已深度巡检模块时间表

| 模块 / 区域 | 最近 Open 巡检日期 | 结论备注 |
| --- | --- | --- |
| `scripts/loop/` & `.github/workflows/` | 2026-12-04 | 已重构为 Loop v4 轻量引擎并修复 Actions 保留规则 |
| `lib/layout.js` / `lib/ocr.js` | 2026-12-04 | 聚焦多批 raw 回放（#7）与 VL 取消透传（QA3） |
| `lib/store.js` 配置并发 | 2026-12-04 | 聚焦 #8 配置并发保存竞态 |


## Open 轮次记录

<!-- loop-open:open-20261204T055931Z -->

### 2026-12-04 05:59 UTC · open-20261204T055931Z

- **固定基线**：`9d414a96dd24c969a3fe88e45c811ce42589f81c`（本轮开始时的最新 `origin/dev`），读取两处记忆前已执行 `git fetch origin`；滚动分支此前不存在，本轮从该基线建立。
- **Open A**：INCOMPLETE。仅静态巡检 `lib/translate-jobs.js` 的启动、暂停、恢复、持久化、订阅及调用方；自动安全检查中断，未完成隔离复现，没有可提交候选。不能登记为完成巡检后的 NO_NEW_FINDING；不更新该区域的深度巡检完成日期。
- **Open B**：1 项 P2 新发现 `reader-annotation-mutation-stale-response-cross-paper`，登记于 [#87](https://github.com/qianxi-00/dsh-paper-workbench/issues/87)。正常时序保持 B 标注；延迟 A 回包则显示 A 标注，编辑错位卡片后 B 的真实本地存储新增 A 记录。Windows / Node v24.20.0 / 仓库原有 DOM/VM + 真实标注 API；使用不同正文、段落键与 revision 的合成论文，无真实 PDF/OCR/Vault。Leader 独立复跑 exit 0（表示成功检测到缺陷及正常对照成立，不是修复通过）。
- **去重**：轮末重读 GitHub 全部 38 Issues / 48 PRs、dev 账本与教训库及当前滚动分支；逐项排除 #78 的七项，与 #36 的缺失 text 校验和 #61 的 DocumentFragment 选区清理根因不同。`v4.mjs dedupe` 返回新指纹。本轮仅创建 1 张 Issue。
- **验收边界**：尚未修复；真实浏览器/DSH 宿主、远端数据库未验。迟到删除/段落清除/全部清空与 A→B→A 代次作为同根因验收范围，未宣称这些分支已动态复现。
- **每日汇总**：初始账本由 [PR #81](https://github.com/qianxi-00/dsh-paper-workbench/pull/81) 于 `2026-12-04T04:03:17Z` 合入 dev；本轮不足 24h，暂不提汇总 PR。最早在 `2026-12-05T04:03:17Z` 且有未汇总新增记录时提交一张 `agent/loop-memory → dev` PR。
