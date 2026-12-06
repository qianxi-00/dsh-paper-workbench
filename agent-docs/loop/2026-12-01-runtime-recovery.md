# Loop 交付身份与中断恢复

开始日期 2026-12-01，验证跨至 2026-12-02（Asia/Shanghai）。基线为 `aebd5e7d869105c77cb60b387fcf9aeac64c6937`，工作分支 `agent/loop-runtime-recovery`。范围仅为 `scripts/loop`、既有 Loop 测试和本目录；没有更改包、依赖、bot 配置、认证、automation 开关、生产 sidecar 或 release controller。

## 方案与执行

- [x] 在已有 report/native receipt、CLI、transaction/CAS 接缝增加可复现回归，先观察具体 RED。
- [x] 保留 assignment 的输入 SHA/tree，在完成报告中核验独立 `feature`，将真实交付绑定到 native report digest、登记 worker Git 与 GitHub 分支头。
- [x] 增加公开 `recover-assignment`：只接受原 assignment 的撤权失败/停止与正面退出证明，保留 INTERRUPTED 历史和原 owner/stage；下一次使用 attempt+1 的 fresh role chat。
- [x] 分开验证 baseline 原 owner 与后续 Close assignment 的轮次，兼容真实 baseline 续接。
- [x] 校正单一 completion payload 和 Codex owner defaults 的 runbook，保留既有 receipt/task/dispatch/pane/Run/digest 检查。
- [x] 冻结运行时代码后再次完成完整隔离 npm/posttest；最终纠正测试夹具也通过独立复跑和单提交 detached checkout 验证。

交付约定：提交并推送本分支、创建面向 dev 的 PR，真实 commit/PR 记录在原生 worker_done 中。由 root review/integrate，不在本任务合并或运行 Open/Close。

`state.report` 原来直接把 `report.testedSha/testedTree` 写为 feature，实际只是开发 assignment 的输入。现在 close-dev PASS 必须提供 `{branch,sha,tree}`；native adapter 核对 worker 当前 Git branch/HEAD/tree、输入祖先、GitHub exact ref 和完整 body/digest。QA 仍使用自身 assignment 的 tested identity，目标改为这个已核验的真实交付。新交付清除旧 QA。

原来的 question closure 路径刻意拒绝已有 assignment，因此 stopped worker 会永远占据 RUNNING。新命令不改该 closure 路径：先查原 dispatch 的 full record，确认 task/nativeRun/assignee/登记 worktree/pane/incarnation/resource owner 一致、未换主、terminal revoked failed/stopped、projection 为 `liveness={verdict:"exited",source:"execution_host"}` 且原生 `observation.exactWorker=true,status=exited`。CAS 保留证据及旧 assignment 为 INTERRUPTED；无 report、QA PASS、伪造 completion 或 owner/stage 变化。未知 liveness、活动/成功完成/换主 worker、未解决 release/merge 副作用均拒绝。

## RED 与验证证据

| 检查 | 结果 |
| --- | --- |
| `node --test --test-name-pattern='Close Dev records the delivered feature' scripts/test-loop-corrective.mjs`（实现前） | exit 1：期望实际交付 `aebd5e7...`，实际却是输入 `797db846...`；输出的 feature 缺 branch。修复后 exit 0。 |
| `node --test --test-name-pattern='recover-assignment preserves' scripts/test-loop-corrective.mjs`（实现前） | exit 1，`Unknown transition: recover-assignment`；修复后 exit 0。 |
| `node --test --test-name-pattern='recovery supports baseline QA' scripts/test-loop-corrective.mjs`（新增跨轮 owner 回归） | exit 1，`Recovery must name the exact persisted Close assignment and owner`；分开校验原 owner/assignment round 后 exit 0。 |
| `node scripts/test-loop-runtime.mjs`、`node scripts/test-loop-env.mjs` | exit 0。 |
| `node scripts/test-loop-isolated.mjs scripts/test-loop-corrective.mjs` | 最终 44/44 通过，exit 0；包含受控 GitHub ref 与公共 recovery CLI。 |
| `node scripts/test-loop-release.mjs` | 7/7 通过，exit 0；未修改 canonical helper 或其安全测试。 |
| `node scripts/test-loop-isolated.mjs --npm-test` | 两轮均 exit 0，包含真实 `posttest`；最终运行时代码冻结后的第二轮包含跨轮 baseline gate 修正与 runbook/prompt。数据/profile/cache 使用临时目录，移除 live credential 变量。 |
| 单提交 detached checkout 中的隔离 corrective 回归 | 44/44 通过，exit 0；native dispatch 夹具自建双提交 Git 仓库，不依赖调用方分支名或父提交，兼容 Actions 的 detached/shallow checkout 形态。 |
| `node --check`（5 个 Loop 模块和 2 个修改的测试）、`git diff --check` | 7 项语法检查通过，diff 无空白诊断。 |

测试覆盖真实临时 Git source/worker 分离与祖先检查，远端 head/body/tree 冲突，旧输入 QA 拒绝，full exit proof 缺失/活动/不明/换主拒绝，baseline/Issue、CAS 冲突、幂等重放、迟到报告、原 chat 复用拒绝，以及公开 CLI 对 caller observation 的覆盖。外部 Orca/GitHub 响应在测试中替换，Git identity、state transition 和 CLI 仍实际执行。

完整 npm 回归的跳过项：未配置 Obsidian vault，临时库无真实论文 text.json（含缓存/原生 TOC 三项），本机无 RETRO.pdf/FlashAttention.pdf 等真实样本，未提供 OCR token 的真机联调。联网检索用例该轮未出现 SKIP。这些不代表真实模型、OCR、24h 发布、宿主 UI 或用户文库质量已经验收。

## 只读真机观察与部署边界

对真实 sidecar revision 42 仅做只读检查。baseline 原 owner 是先前 Close round，而 `close-qa:2` 在后续 Close round 派发；该事实暴露并推动修正了过严的同轮假设。修正后，调用同一个 `interruptedAssignmentObservation` 读取 `ctx_c22761f5a592`，得到 `failed`、exactWorker、登记 worktree 匹配与 execution_host 的 exited 证明，退出码 0；前后 revision 均为 42。未调用真实 `recover-assignment` 或 transaction。

另一次只读检查将 `msg_32bb78b8a534` 的 native body 原样作为 report 提交给 `reportReceipt`，严格 digest 检查返回 `Successful structured report digest missing or mismatched`。该 body 使用 `featureBranch/featureSha/featureTree`，其 digest 是 `85a1efe1011ec07075617438af7b1ea6951503fe2f24fe8aabbbd209eef7dc98`，native payload 的 reportDigest 是 `9e4a7893f429d467870ec923ee739316b19722559a5181ab33f5f987ba474942`；payload 的 protocol/verdict/task/dispatch/outcome 字段确实齐全。本地 `git rev-parse d49b2143a06ba1057457d71865ea8a2f4b9df6f6^{tree}` 得到 `a9410b246acf7ca23fc72e77b5f056a70e2c9843`，不能用任务早期记录的另一 tree 替换。receipt 检查没有放宽；这不是本任务可以伪造 completion 或重写历史来解决的问题。root 在真实导入前仍须核对 worker 原本 hash 的完整 report 对象及实际 Git 交付。本次未导入该 report，也没有宣称原 #7 已获 QA 或发布许可。

操作入口见 [停止 assignment 的原生恢复](operations.md#停止-assignment-的原生恢复)。input 的 roundId 来自待恢复 assignment，baseline/Issue owner 保持原始值，最新 revision 来自紧邻的 `show`。部署、实际恢复、角色重派、PR 合并和任何 release 行为由 root 另行执行。
