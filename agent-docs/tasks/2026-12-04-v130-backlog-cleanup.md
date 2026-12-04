# v1.3.0 存量快速收口

日期：2026-12-04。状态：in_progress。依据：Owner 明确授权独立快速审查、合并、推送和清理；不执行旧 Loop v3 调度仪式，不修改 Loop v4 保护路径，不启动 worker 或 automation。输入为 dev `40f4d975`，业务 PR 合入后的集成基线为 `40baac9b966291db55ad86ca6ef69ad156b30abd`。包版本仍为 1.3.0，此任务不发布 npm 或部署宿主。

交付 PR：[修复 #82](https://github.com/qianxi-00/dsh-paper-workbench/pull/82)。首次 CI 尚在运行时，主会话 [Loop v4 #81](https://github.com/qianxi-00/dsh-paper-workbench/pull/81) 已合入 `dev@7ddd0209826ad2e9c48161c8700859002ede615d`。本分支以 `43c4d6b` 再次同步，仅解 `package.json` 的测试清单与本次项目状态说明两处冲突：使用上游 v4 测试入口并补回配置并发用例，上游 Loop 状态段落完整保留。相对新 dev 的全部指定保护路径无 diff；新基线的全套与 CI 单独验证，不计入首次运行结果。

八个业务 PR 已审查源码 diff、回归内容和六项成功 CI，均无须改动即可合入 dev：

| PR | 内容 | 合并提交 |
| --- | --- | --- |
| [#20](https://github.com/qianxi-00/dsh-paper-workbench/pull/20) | 离线表格刷新继承 input 身份 | `2b04949fadb5fbc771f7681dfc81b6d60b7c7e4f` |
| [#24](https://github.com/qianxi-00/dsh-paper-workbench/pull/24) | Obsidian 首次并发创建在目标队列内合并 | `cf6b428e93b4832992d17c89015b1aa6f5e7ae9f` |
| [#25](https://github.com/qianxi-00/dsh-paper-workbench/pull/25) | 配图清单按 PDF 内容 hash 失效 | `b9f3a6112c52cd5a53a5ed0e1c295e9075fbb459` |
| [#43](https://github.com/qianxi-00/dsh-paper-workbench/pull/43) | 拒绝越界回环 Host 八位组 | `65f58e4a596472f41727781b99f4e250c1b53f98` |
| [#44](https://github.com/qianxi-00/dsh-paper-workbench/pull/44) | 表格只识别精确 span 属性 | `12486f092e64a63ce0e86c576121d0f1b0361e3d` |
| [#50](https://github.com/qianxi-00/dsh-paper-workbench/pull/50) | 讲解的标注/研读笔记独立降级 | `932601986c1c1898f9ea702b9ee4da60c29cb9ce` |
| [#62](https://github.com/qianxi-00/dsh-paper-workbench/pull/62) | Python reset 隔离旧在途探测 | `3d236877210e578cf7390fe063f7a2ff869e0e60` |
| [#63](https://github.com/qianxi-00/dsh-paper-workbench/pull/63) | 提取正文前拒绝超限页范围 | `40baac9b966291db55ad86ca6ef69ad156b30abd` |

[#40](https://github.com/qianxi-00/dsh-paper-workbench/pull/40) 因已被 #69 取代而关闭；[#80](https://github.com/qianxi-00/dsh-paper-workbench/pull/80) 因旧 Loop v3 report 兼容 Draft 将由 Loop v4 取代而关闭，两者已附中文说明。

四项补充整合：

- Issue #8：`d6cc460` → `1cdd976`，保留共享配置队列、失败恢复、凭据清除和规范化回归。
- Issue #7：`866f685` → `ea92c95`，补齐 `layout.refill` RPC 成功与拒绝路径；与 #20 的唯一冲突是一行测试说明，合并后两组测试均保留。
- arXiv：`223e329` → `f737132`，保留 3.2 秒礼貌队列、429/暂时性错误退避；`1e5dfb7` 补充恢复成功、永久错误不重试及重试后游标断言。
- baseline QA3：`5f8b334`，仅在 VL 补页的 submit/poll/fetch 传入调用方 signal；测试保留真实 runner、OCR helper、解析与归档，仅替换 PDF/传输 I/O。

本次测试环境：Windows、Node v24.20.0、Python 3.13.15。各测试进程使用独立临时 `DSH_PAPER_WORKBENCH_DATA`、`PYTHONUTF8=1`、`PB_FORCE_SYNTH_SAMPLE=1`、空 `PADDLE_OCR_TOKEN`。

| 命令 | 本次结果 |
| --- | --- |
| `node scripts/test-config-concurrency.mjs` | exit 0 |
| `node scripts/test-layout-replay.mjs` | exit 0，包含 RPC 与表格 input 回归 |
| `node scripts/test-ocr-cancel.mjs` | 修复前 13 PASS / 3 FAIL、exit 1；修复后 16 PASS / 0 FAIL、exit 0 |
| `node scripts/test-search-pagination.mjs` | exit 0，包含新增 429 恢复及请求间隔检查 |
| `npm test`（含 posttest，v4 合入前） | exit 0，753 秒，源码 HEAD `074471371eb05851a9584d74b974958b9396f286` |
| `npm test`（含 posttest，v4 合入后） | 重新执行，结果以 PR #82 和交付报告为准 |

全套中 Python PDF 质量 10/10、自检和 posttest 三项均成功；真实 arXiv/OpenAlex 查询成功。明确 SKIP 共五条：未配置 Obsidian Vault、RETRO.pdf 缺失、FlashAttention.pdf 缺失、单栏正文伪表样本缺失、未配置真实 OCR 联调。`paper_search_online` 的外网工具用例另因合成样本模式跳过；不将这些边界描述为真实环境验收。PyMuPDF 的 `fitz` 导入产生弃用警告，未导致测试失败。文档本地链接 37 个目标及 `git diff --check` 通过。

清理前已在仓库外 `20261204-cleanup` 备份指定 transport 未提交 diff（19891 字节）、`8348432` 的 git show patch（181070 字节）、全部 Git refs 的 bundle（`git bundle verify` exit 0），以及历史 worktree 的暂存/工作区 patch 和未跟踪文件。具体备份位置和逐项清单随本次交付提供，不写入公开仓库。

Git 实际登记 27 个 worktree，24 个历史项已通过 `orca worktree remove --force` 删除，保留主目录、本会话和活动 Loop v4。34 个历史本地分支已删除，其中 12 个为旧 `qianxi-00/*`，当前同前缀分支保留；未合并的本地分支已先进入 bundle。按 origin/dev 祖先关系核对并带精确 lease 原子删除 28 个远端已合并分支。4 个退出/失败 worker 的残留资源已回收，另两项确认已释放。根目录误建 CON 文件已按精确路径删除，主目录 status 为空；Loop v4 内容保持独立。

远端验收：等待 PR #82 最新精确 head 的六项 CI 成功后合入，再核对核心分支 SHA、关闭 Issue #7/#8 并报告实时开放事项计数。合并和 CI 的最终状态以该 PR 的 Checks 与 GitHub 时间线为准。未验证真实 OCR/VL、模型、宿主 UI、外部数据库或真实 Vault。
