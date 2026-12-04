# 项目状态与证据快照

核查日期：2026-11-20（Asia/Shanghai）。这里记录本轮调研基线、已验证结果和接续事项，不是远端状态的实时镜像。新任务先读根 [AGENTS.md](../../AGENTS.md)，再按 [资料维护规则](../README.md) 更新有变化的结论。

后续的任务状态、失败/取消运行及 Loop 准入与调度快照见 [2026-11-25 项目任务盘点](2026-11-25-task-run-audit.md)。该报告使用当日 Multica/GitHub 与附件证据，保留本页 11-20 的历史验证范围，不把新任务交付或离线测试视为真实环境已验收。

2026-12-04 的 Owner 授权存量收口见[执行记录](../tasks/2026-12-04-v130-backlog-cleanup.md)：八个业务 PR 已合入 dev，四项补充修复、隔离回归和历史工作区清理分别记录；下表继续保留 11-20 的历史基线。

## 本地与远端

项目为公开仓库 [qianxi-00/dsh-paper-workbench](https://github.com/qianxi-00/dsh-paper-workbench)，默认分支 `main`。本轮开始时，GitHub 远端只有四个核心分支；本地另有未合并的 Agent 工作分支。不要因为远端分支较少就删除本地未合并工作。

| 远端分支 | 调研开始时的完整提交 | 用途 |
| --- | --- | --- |
| dev | `7a9d9e6a85559c941eceb7ee8cacb2a06ae812ae` | 日常开发集成 |
| test | `a057a55cea5fa91138d721823a13be4574b61fb8` | 由 dev 晋级的集成测试 |
| prod | `5365e51227cff98f7b4d95629d475919e0a50b1a` | v1.2.0 稳定发布点 |
| main | `b5aee8b8886c460f734edfc25dbb450c17a17992` | 默认展示分支，由 prod 同步 |

表中是文档同步前的基线。后续提交会改变分支头，实时位置用 `git ls-remote --heads origin` 或 GitHub API 复核；不要为了记录本文件自己的提交而反复修改快照。

- 本地 `agent/fix-retrieval-rate-limit@223e329` 比该 dev 基线多出检索限流修复，涉及 [arxiv.js](../../lib/arxiv.js) 和 [分页测试](../../scripts/test-search-pagination.mjs)，当时未推送。串行礼貌队列和新的退避策略属于该分支，不能声称它们已进入远端稳定版。
- 本次文档工作从 dev 建立 `agent/agent-memory-guide`，携带上一轮重写的根指南，避免把上述业务修复一并推送。该临时分支的最终合并与清理由本轮任务记录和 Git 状态核对。
- 开始核查时，本地与远端根目录均为 `.github / assets / docs / lib / scripts / skills` 等项目内容，远端没有 `agent-docs/`。新增目录负责源码开发协作；[论文工作区模板](../../assets/workspace-skills/) 仍属于插件部署材料。
- 包版本为 1.2.0。各核心分支、v1.2.0 与本地检索分支的工作流、包清单和安装入口在本轮核查时一致。远端目录、市场及运行链接集中在 [发布运维](../operations/release-and-distribution.md)。

## 已有验证与适用范围

2026-11-20，曾在本地 `223e329` 基线上以临时 `DSH_PAPER_WORKBENCH_DATA`、`PB_FORCE_SYNTH_SAMPLE=1`、`PYTHONUTF8=1` 和空 `PADDLE_OCR_TOKEN` 执行 `npm test`，包含 posttest，退出码 0。Python PDF 质量 10 个用例和协处理器自检通过；真实 arXiv/OpenAlex 检索及临时 PDF 下载成功。

该结果是历史业务回归证据，不是本次文档分支重新运行的结果。真实 OCR、真实 Obsidian Vault、部分本机论文样本有跳过；本机 DSH 原生 UI、真实 PG/MySQL 服务及复杂论文全库质量未验收。原生桥与数据库协议测试使用夹具或模拟服务，不能替代真实环境验证。

远端各核心分支的既有 CI 和 v1.2.0 Release 运行均核查为成功，详细运行 URL 见 [CI/CD 证据](../operations/release-and-distribution.md)。后续文档提交触发的新 CI 需单独查看，不能沿用这些成功记录。

## 当前已知边界

以下为源码调研得出的待核实事项，未在本轮修复；对应可执行任务见 [维护 backlog](../tasks/2026-11-20-maintenance-backlog.md)。

- **配置并发 patch：已整合进本次收口候选。** GitHub #8 / QIAN-35 的 `d6cc460` 以 `1cdd976` 整合，共享配置读改写队列和两个设置 API 的锁内规范化均保留；本次定向回归 exit 0。原候选红绿证据与历史跳过项见[配置任务记录](../tasks/2026-12-03-config-patch-race.md)，本次完整测试与合入证据见[收口记录](../tasks/2026-12-04-v130-backlog-cleanup.md)。
- **多 raw 页身份：主要修复已在 dev，补齐 RPC 回归。** GitHub #7 的页级 raw 回放实现已由 PR #10 合入；本次以 `ea92c95` 整合 `866f685`，覆盖 `layout.refill` 成功重建文档以及拒绝后不重建。与 PR #20 的表格离线 input 身份回归一起运行，版面回放 exit 0。真实云端和论文质量仍受[原候选边界](../tasks/2026-11-26-layout-raw-replay.md)约束。
- **取消与 VL 补页：三个漏传点已修复并离线验证。** `runLayout` 的 VL submit/poll/fetch 透传调用方 signal。真实 runner/OCR helper 配合假传输，在三个阶段取消的新增回归由 3 FAIL 转为全脚本 16 PASS / 0 FAIL，验证立即结束、停止后续阶段、保留已发布版本与主模型断点；不代表真实云端取消验收。
- **文档漂移。** [v4](../../docs/v4-layout.md) 的坐标描述仍需核对；[v7](../../docs/v7-quality.md) 已随 PR #10 返修候选同步 ir-5、页级 rawRef、旧 ir-4 离线升级及主模型/补充角色边界。旧 head f96a995 的独立结论为 rejected / request changes，新候选待精确 head 补验，不能视为已发布保证。
- **质量证据边界。** 已有真实语料采集记录，但 [人工 gold](../../docs/quality/README.md) 未完成；行守恒、合成样本和算法 fixture 不能推导真实论文字符召回或表格质量达标。
- **发行渠道各自推进。** QIAN-25 已增加四源只读检查及时间戳/响应摘要证据。当前各源的收录、固定 tarball、镜像版本与外部依赖统一见 [发布运维](../operations/release-and-distribution.md#四源检查与后续版本维护) 和 [任务记录](../tasks/2026-11-20-distribution-indexes.md)。检查器的 `verified-live` 仅表示目标条目在公开索引中存在且 npm 来源正确，不证明宿主安装、兼容范围或本机 UI 已验收。

修复或重新验收后，用新的提交、命令或运行链接更新条目及任务状态；过期结论可以移入带日期的交接记录，当前入口只保留仍需关注的内容。
