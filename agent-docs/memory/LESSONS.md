# Agent 工程教训库（LESSONS）

本文件借鉴 `yetone/magpie` 的复盘机制，记录 Close 开发、QA 返工、发布验证与运维排查中暴露的真实工程教训。

- **写入时机**：每次 Close 任务（开发返工、QA FAIL 或发版踩坑）结束时，随该任务的 PR 一并追加或更新 `Seen` 计数与证据。
- **晋升规则**：同一根因在 **≥ 3 个不同日期/任务** 反复出现时，由 `leader` 提炼为硬规则晋升写入根 [AGENTS.md](../../AGENTS.md)，并在本条标注 `Graduated`。

---

## 活跃教训记录

### L-028：按 tag 查不到 draft 不代表发布不存在，恢复必须核对同一签名 tuple 的实际副作用
- **Seen**：1（2026-12-05 stable run 47508985001；`scripts/test-release-safety.mjs`）
- **现象**：formal npm 与不可变 tag 已写入后，控制器丢弃创建 draft 的 POST 返回值，再按 tag 查询；GitHub 的 tag 入口对 draft 返回 404，导致 `GitHub stable release identity conflict`，留下零资产草稿和未完成的 stable-intent。
- **同任务 QA 返工（#135，不重复累计 Seen）**：registry 的 E404/旧 latest 不能推翻已验证的正式 tag/draft。跨服务证据矛盾或查询不确定时，在任何 abort/重新 publish 前保守停止，保留原 signed intent 与每条历史的字节；同次调用已确认的副作用不因后续缺失读回而遗忘。只有两边均明确无副作用才保留原过期 abort；一致副作用恢复仍复用原 intent。回归从公开 workflow 自然制造首资产中断，再推进 72h 注入 registry 矛盾，覆盖 tag-only、不确定查询、恢复后幂等与真正无副作用过期控制。annotated-tag 正向夹具应在真实创建阶段生成正式 tag，不能预置正式 tag 又将场景称为无副作用。
- **规避做法**：创建前及重启时完整分页读取受控 release 列表，拒绝同 tag 的多个候选或重复行，按经校验的 ID 读回同一 candidate 正文及 release 状态；POST 响应也单独验证。prod 身份仍由实际不可变 tag 解引用证明，`target_commitish` 不能替代。已有资产先核对名称唯一性和真实字节，仅补齐缺项，全部校验后才公开。已有匹配 npm 副作用通过原签名 intent 对账，保留满期、新鲜探针、来源和 payload 门禁；不能重发版本、移动 tag 或按无副作用过期 intent 重启灰度。通过公开 workflow 入口覆盖 draft 隐藏、部分上传、丢回执、跨页歧义及权限/服务错误，并交付冻结 trusted-main 的最小同源 patch；dev 修复通过不等于线上控制器已生效。


### L-027：来源身份相等之前必须先验证双方格式，全部页通过后再评分
- **Seen**：1（2026-12-05 #53；`scripts/quality/test_cli.py`）
- **现象**：gold与prediction同为`not-a-sha256`时，非空与相等检查放行，公开CLI仍exit 0、`evaluated`并输出CER。只检查gold会漏掉prediction入口；在逐页计分时才校验后页，也会先执行前页评分。
- **规避做法**：在既有页索引阶段共用字符串/64位ASCII hex校验，全部gold和已提供prediction页通过后才计分；保留逐字身份比较与缺预测页惩罚。公开CLI及主校验入口覆盖短长、非hex、Unicode、空白、非字符串、缺失和后页坏值，检查错误不含评分；用合法大小写、大小写mismatch和正常指标作对照。格式校验不认证PDF字节或人工身份，无PDF输入的工具必须明示该边界。将既有质量CLI套件接入默认测试与CI，避免专项回归长期游离。

### L-026：npm 配置探针的临时路径也可能触发上游凭据脱敏
- **Seen**：1（2026-12-05 #128 独立 QA 返工；`scripts/test-release-safety.mjs`）
- **现象**：Node 24.20.0 附带的 npm 11.19.0 在 `config get cache` 中以 `redact(value) !== value` 判定私密配置；隔离 TEMP 含标准带连字符 UUID 时，`@npmcli/redact` 的 UUID 规则使正常缓存路径被拒，真实子进程 exit 1，stderr 为 `The cache option is protected, and cannot be retrieved in this way`。只改变 TEMP 的普通路径、UUID 路径、同值去连字符路径、普通路径对照依次为 0/1/0/0；成功时受控缓存已被 finally 清除。
- **规避做法**：仓外验证器为全新隔离根使用不含 UUID 格式的随机十六进制后缀，仍隔离 DATA/HOME/USERPROFILE/APPDATA/LOCALAPPDATA/TEMP/TMP；保持真实 npm、原版路径及清理断言、默认并发和超时。先保存真实 status/signal/error/stdout/stderr 与路径，再作单变量因果对照，不能以刷绿全套、跳过断言或接受 exit 1 代替修正。此结论只解释该 npm 配置探针，不解释同期 PDF 桥首次取消竞态，也不声称修复了上游 npm。

### L-025：单页几何契约必须在选区快照里保留跨页拒绝状态
- **Seen**：1（2026-12-05 #128；`scripts/test-reader-bridge.mjs`）
- **现象**：原文 Range 的全部矩形按起始页归一化，后续页被夹到 `y=1`，强制最小高度又产生越界；菜单仍经真实 notes RPC 保存并提示成功。按钮点击时重取 live Range 还可能覆盖菜单原选区的几何身份。
- **规避做法**：沿用单页笔记契约，在共享捕获入口核对 Range 两端的页面，将跨页拒绝状态随菜单快照传递，保存前提示分别划选且零写入；边缘矩形不能以最小尺寸突破页界。回归使用完整阅读器事件、真实 notes.save/get、新进程读回与重开渲染，覆盖正反向、选择收起/改变、近页底、过短文本、既有备注和高亮；真实浏览器和 DSH 验证分别报告。

本任务首次同步 `dev` 时，上游 L-021 / L-022 已分别用于输入法与重译恢复教训；本任务几何与 npm 路径教训改为上游未用的 L-025 / L-026，保留各自原始证据和 Seen，不合并不同根因。

### L-024：分页只能推进本页预算能够返回的来源，不能先双取再截断
- **Seen**：1（2026-12-05 #21；`scripts/test-search-pagination.mjs`）
- **现象**：普通双源检索 `limit=1` 仍各取一条并推进两个来源的位置，聚合截断后另一来源的独有结果永久不可达。四条互不重复的假上游结果通过真实 `searchOnlinePage` 翻到 exhausted 只返回两条，旧有偶数预算和 Feed 轮转测试未覆盖此路径。
- **规避做法**：复用 Feed 的有界来源轮转思路，预算不足以同时容纳两源时只请求本轮来源；未请求或失败的来源不推进，耗尽来源让位。cursor 只携带有界调度位置并校验范围，保留查询/来源/页大小绑定，不落盘未入库结果、不缓存剩余结果。回归从公开函数遍历至终止，逐页核对预算及最终可达集合，覆盖奇偶预算、空源、单源、跨源重复及两种来源各自失败后恢复。默认 UI 的 100 条批量、真实 DSH、真实上游数据与线上发生率需分别取证；合成小批量夹具不证明这些场景受影响。

### L-019：附件完成不代表请求仍有效，排队中的 focus 也要在执行时检查原代次
- **Seen**：1（2026-12-05 #115；`scripts/test-native-workbench.mjs`）
- **现象**：框选截图经本地 `conv.attach` 返回后直接刷新旧 focus 并提交；同会话切篇或会话 A→B→A 时，底层 session ID 校验仍放行。只补附件回包校验还会漏掉 focus RPC 等待、排队执行以及 prepare 期间关闭重开的窗口。
- **规避做法**：复用论文 ID/代次、会话选择代次、展开状态和精确 retain reference 的共同守卫，在附件/上传回包、focus 排队执行及回包、提交前验证，必要作用域缺失则拒绝。关闭或重连同步作废旧选择代次；过期附件可留在原对话，但不恢复旧提问或覆盖新 focus。用完整 Workbench 假宿主夹具覆盖本地与无有效回执 fallback、原生上传、切篇/ABA、关闭重开、卸载、scope 失效及排队 focus；保留同篇翻页正常发送、requestId 一致、零 Agent cancel 和不重发未确认消息的对照。真实 DSH/浏览器与附件后端需另行验收。
- **同任务 QA 返工（不重复累计 Seen）**：默认四并发全套中的 PDF 桥 `empty-timeout ready` 等待失败，不能由业务专项通过、旧六 CI 通过或单跑桥接通过覆盖。先保留首次失败，再比较精确基线、head 与同步后版本的夹具/产品 blob，使用独立数据和用户目录执行真实 npm 生命周期。1500ms 工具计时与 5000ms ready 等待只能提出启动时序假设；缺少当次子进程观测时不能断言负载或业务修复为根因。同步后即使全套通过，也只绑定新 tuple，不能宣称已消除桥接竞态；新 head 仍需全新独立 QA。

### L-014：清理必须证明会话静止、精确 HEAD 已合入及任务完成，失败后逐项记录实际副作用
- **Seen**：2（2026-12-05 #107；2026-12-05 #134 独立 QA 回收与 guard 绑定）
- **独立 QA 生命周期**：QA 分支不等于开发 claim 分支，不能靠分支前缀或无 claim 推定任务结束。用同路径、精确 HEAD、`close-qa` 终态 checkpoint 的 issue 关联 `DONE` 开发 claim，同时核验相关 Loop 分支已合入；QA 写 checkpoint 不得覆盖开发分支或把 claim 完成。保留 QA 时也保护其关联开发分支，删除 QA 分支时再次核对本地/远端 tip 等于 checkpoint SHA。同 guard 重入必须校验原 session/role/round 后才更新已有绝对目录映射，省略路径不清空、不额外占槽。botHome/角色名无法证明全部执行路径，当前接口无证据时仍全局保留；不得用自报声明解除保护。
- **#134 同任务 QA 返工（不重复累计 Seen）**：工作区注销不代表 checkpoint 失效。分支独立清理入口和执行前 freshPlan 必须核对同路径或同分支的全部记录，终态、SHA、issue、role、path 和 branch 一致才能授予删除资格；一条陈旧 DONE 不能覆盖未终态记录。claim 索引与内部 issue 不一致时不能提供完成证明，但索引仍指向的已知 Loop 引用必须保守保护。严格身份校验用于删除授权，宽松的已知引用关联用于保留，目录消失也不能抹掉后者。用真实临时 Git 的本地/远端 refs 覆盖孤立分支、冲突记录及计划后证据变化；原 QA FAIL 与新 head 的回归/CI 分别留证。
- **同任务返工（不重复累计 Seen）**：空闲 Orca 行缺 path 仍是未知身份，必须在共享快照入口拒绝，覆盖计划、执行前和执行后观察；不能用路径 `some()` 的 false 冒充已注销。工作区保留时，同路径 checkpoint 的全部已知 Loop 分支均应保护，不依赖 checkpoint 终态或 SHA 精确匹配；删除资格仍要求终态与精确 HEAD。用已合入分支隔离验证引用保护，另测删除后快照失去 path 时登记为 null、停止分支清理。
- **现象**：cleanup 只查询旧 worker dispatch，漏掉专属 Bot chat 与 v4 guard；`branch:null` 又跳过合并校验，活跃 detached QA 因而进入清理。Orca 失败后继续 Git 删除并 prune，没有检查剩余状态，导致 `Permission denied` 后目录虽残留，`.git` 和 Git/Orca 登记已丢失。
- **规避做法**：读取完整 Orca worktree/chat 活跃快照和 Loop guard/claim/checkpoint；身份缺失、查询失败或未完成时保留。每次 apply 前重新刷新远端并验证精确 HEAD 的可达性，不能拿本地 dev 或同名远端分支短名代替。失败后不 fallback、不 force、不 prune，记录每一步的目录/`.git`/Git/Orca 前后状态，未知明确写 null。用临时 Git 仓库、临时 `--dir` 和受控 Orca 响应复现活跃/未合入/部分失败，同时保留已完成且已合入的正常放行对照。跨平台 fixture 的临时根、Git cwd 与删除边界先统一为 native realpath，保留防越界断言，覆盖同仓库目录别名及指向根外的链接，避免 macOS `/var` 与 `/private/var`、Windows 路径别名导致误判。

### L-001：取消信号（AbortSignal）必须贯穿主路径与所有降级/补页分支
- **Seen**：2（2026-11-26 #12；2026-12-04 baseline QA3）
- **现象**：主 OCR 路径已支持 `AbortSignal`，但 `lib/layout.js` 启用 VL 补页降级时未向 VL `submit`/`poll`/`fetch` 透传 `signal`，导致取消后请求挂起。
- **规避做法**：修改任何带重试、降级或 fallback 的异步流程时，grep 该函数所有子调用并验证取消信号全链透传，测试需覆盖降级分支而非只测主路径。

### L-002：Actions 定时清理必须同时识别 `workflow_dispatch` 与 `tag push` 两种发布形态
- **Seen**：1（2026-12-04 Loop v4 审计）
- **现象**：`scripts/cleanup-actions.mjs` 原先只按 `publishedReleaseTags.has(head_branch)` 保留 Release run，忽略了 `release.yml` 改为 `main` 上 `workflow_dispatch` 后的 24h 灰度链路，存在凌晨误删 `qa`/`canary` 证据产物的风险；且工作流未合入默认分支 `main` 时定时任务不会运行。
- **规避做法**：任何依赖 GitHub `schedule` 的工作流必须在 `main` 上核验激活状态；清理策略按 14 天时间窗保护 `main` 上的 `workflow_dispatch` Release 链路。

### L-003：`billion-context` 模型条目留空会静默回退到全局 650K 窗口
- **Seen**：2（2026-12-02 9 次星驰 100 轮 400 报错；2026-12-04 `/__bili/stats` 实测）
- **现象**：`billion-context.json` 中 `"xingchiapi/gpt-6.1-sol": {}` 为空，导致实际窗口回退为 `650000`（75% = 487.5K 才折叠），短回复高轮数会话在触发折叠前即撞上上游 100 轮上限。
- **规避做法**：新增或切换上游模型别名时，必须在 `billion-context.json` 的 `http://127.0.0.1:3425` 与 `http://127.0.0.1:3425/v1` 下同时显式配置较小折叠窗口（如 `200000`）并通过 `/__bili/config` 与 `/__bili/stats` 实测确认，同时在长任务中保留 70 轮 checkpoint 换会话兜底。

### L-004：本地状态机不得把编排仪式放大到超过模型单会话承受上限
- **Seen**：2（2026-12-01/02 Loop v3 多次卡死与 marker/digest 冲突；2026-12-04 架构重构）
- **现象**：Loop v3 的 1,576 行 CAS/intent/reconcile/digest 仪式导致单轮推进消耗 60–90 轮对话，且极易因旧格式报告或同轮 marker 碰撞永久阻塞；同时缺乏 worktree/分支自动清理，累积出 28 个 worktree 与 37 条本地分支。
- **规避做法**：以 GitHub Issue/PR/CI 为业务真相源，本机工具（`scripts/loop/v4.mjs`）只保留极简认领锁、并发守卫（≤ 6）、checkpoint 交接和受控发布接缝；每次 Close 合并后必须由 Leader 触发带红线的自动清理。

### L-005：Windows 环境下严禁在 Git Bash 中将交互凭据提示重定向或落盘为 `CON`
- **Seen**：1（2026-11-18 遗留，2026-12-04 清理）
- **现象**：仓库根目录曾因 POSIX 工具向 Windows 保留设备名 `CON` 写入凭据提示而残留 69 字节普通文件，常规命令无法删除。
- **规避做法**：所有脚本子进程固定设置 `GH_PROMPT_DISABLED=1`、`GIT_TERMINAL_PROMPT=0`、`shell: false`；若遇保留名文件需通过 `\\?\` 扩展路径清理。

### L-006：Windows `shell:false` 调用 `npm` 必须解析 `npm-cli.js`，清理计划必须区分本地与远端合并集
- **Seen**：1（2026-12-04 `v130-test-qa` 独立 QA 检出）
- **现象**：(1) `scripts/loop/market.mjs` 在 Windows 用 `spawnSync('npm', ..., { shell: false })` 触发 `ENOENT`；(2) `scripts/loop/cleanup.mjs` 将本地与远端已合并分支混用同一短名集合，且允许 `explicitBranches` 绕过核心/前缀红线；(3) `scripts/loop/v4.mjs` 未在模块 API 层硬拦 `maxConcurrency > 6`。
- **规避做法**：所有跨平台调用 `npm` 统一经 `process.execPath` 执行 `npm-cli.js`（对齐 `release-candidate-cli.mjs`）；清理计划严格分离 `mergedLocalBranches` / `mergedRemoteBranches` 并禁止任何参数覆盖核心分支或前缀红线；硬上限在函数边界 fail closed。

### L-007：论文修改回包必须绑定论文 ID 与打开代次，切篇同时移除可操作浮窗
- **Seen**：1（2026-12-04 #87）
- **现象**：标注修改请求虽发往原论文，迟到成功回包仍可替换新论文列表，失败提示也会串篇；A→B→A 时仅比较论文 ID 不能排除旧打开代次。真实浏览器补测还发现只清空浮窗引用会遗留可操作 DOM，继续保存可将旧标注写入当前论文。
- **规避做法**：保存、删除、段落清除和全部清空复用同一个 ID + `openSeq` 回包守卫，成功状态、渲染与失败反馈一并校验；保留已提交请求对原论文的有效写入。开始打开论文时先关闭旧浮窗，再重置状态。用不同正文/段落键/revision 的论文验证正常、迟到、失败与重开时序，核验真实隔离持久化，并用真实浏览器补充 DOM 生命周期检查。

### L-008：十进制字号差的包含边界需要按数值尺度补偿浮点舍入
- **Seen**：1（2026-12-04 #64）
- **现象**：`10.8 - 10.2` 得到 `0.6000000000000014`，同页与跨页正文合并直接比较默认 `0.6` 时均误拒绝；自定义 `0.2` 对 `10.2/10.4` 也复现。公开 `mergeBlocks` 回归在旧实现得到 8 个预期失败。
- **规避做法**：复用共享字号差比较，仅补偿与操作数字号尺度相称的机器舍入误差；不要放宽产品容差，也不要把自定义阈值或缺失字号的 `bodySize` 粗略取整。正反方向、包含边界、超阈值、非两位小数配置和其他结构限制都通过公开接口验证。

### L-009：两个原子文件不等于一个原子提交，失败恢复也必须可重启
- **Seen**：1（2026-12-04 #103 A；`scripts/fixtures/store-consistency.mjs`）
- **现象**：`updateMeta` 先替换单篇 meta 再写索引，索引 ENOSPC 后详情、列表和磁盘各持一版，后续页码 patch 从旧索引覆回分类。已有索引串行队列并不能补齐跨文件的失败语义。
- **规避做法**：在同一队列内先写恢复日志，明确以索引替换为提交点；提交前失败恢复旧 meta，恢复失败保留日志并阻止不一致读取，新进程先完成恢复。提交后日志清理失败保留已提交的新值并如实报错。回归同时检查原始磁盘、真实 RPC、单篇/索引持续故障、回滚故障、重启、后续独立 patch 和正常并发，不只比较读 API 的投影。

### L-010：拒收旧请求结果时，也要释放旧代次拥有的忙状态
- **Seen**：1（2026-12-04 #103 B；`scripts/test-reader-bridge.mjs`）
- **现象**：自检 `finally` 的 ID + `openSeq` 守卫正确拒收迟到结果，却也跳过 busy 清理；切篇没有接管，导致后续论文永久禁用自检。
- **规避做法**：打开新代次时释放旧界面的 busy，后台仍按原论文保存；保留旧请求的 ID + `openSeq` 守卫，防止它提前释放新代次正在运行的 busy。用 A→B、A→B→A 和同篇重开，交错旧成功/失败与新请求，核对按钮、提示、报告归属及持久译文。

### L-011：空数据库是合法状态，首次迁移必须有独立完成标记
- **Seen**：1（2026-12-04 #103 C；`scripts/fixtures/store-consistency.mjs`）
- **现象**：同篇删除最后一条标注或清空后，DB 已空而 notes 镜像尚旧；并发 list/doc.get 将零行误判为未迁移，重新导入已删除标注。镜像写失败或旧笔记写入使问题跨重启延续。
- **规避做法**：按论文串行化迁移、CRUD 和笔记写入，以独立持久标记区分未迁移与合法空库；删除前也完成合法旧 notes 首次迁移。只有 ENOENT 可视为空笔记，读取/解析失败不能写迁移标记，标记未持久化前不能删除。保留镜像兼容和跨篇并发，回归核对 DB、notes、重复读取和新进程，覆盖读先/删先、首次迁移、编辑与镜像故障。

### L-012：显式配置别名 patch 必须先区分提交键与历史快照
- **Seen**：1（2026-12-04 #105）
- **现象**：设置 API 将本次 `topics.custom` 与旧配置的 `customKeywords` 直接合并，再交给 canonical 优先的归一化函数；首次保存后的替换和清空都返回成功但保留旧词。
- **规避做法**：共享归一化函数继续保持 canonical 优先，调用方在锁内将本次显式 legacy patch 映射为 canonical 候选，覆盖历史值；同时提交两键时明确 canonical 优先，并用 UI/API/磁盘/新进程及下游查询回归覆盖空数组语义。

### L-013：失败降级保留来源身份，内容键与实例定位各自校验
- **Seen**：1（2026-12-05 #98；`scripts/test-doc-recovery.mjs`、`scripts/test-reader-bridge.mjs`）
- **现象**：PDF 换源后抽取失败仍用旧正文生成新指纹缓存，解除故障及重启后持续读旧文；重复段落共用译文内容 hash 时，批注渲染、跳转和清除也误按 hash 扩散到其他实例。
- **规避做法**：提取失败时返回旧文档及旧身份并标 stale，不持久化新身份；没有可用旧文档则报错，普通读取可重试恢复。译文继续共用内容键，批注统一按已确认的 block/page/section 及复核状态解析唯一实例；歧义保留摘录和备注，回原页提示复核。回归覆盖磁盘与重启、同页重复、译文重绘及删除入口，并用真实浏览器补充保存和跳转证据。

### L-015：读改写不能将读取失败当空库，导航不能将缺失锚点当完成
- **Seen**：1（2026-12-05 #109；`scripts/fixtures/conversation-read-errors.mjs`、`scripts/test-reader-bridge.mjs`）
- **现象**：会话索引 EIO 被通用只读 fallback 归一化为空列表，新建以原子写覆盖全部注册；PDF 书签在 doc.get 失败时保留，但不存在的章节锚点仍触发 reader-state，界面未落到目标页。
- **规避做法**：审计全部会话读改写调用方，局部严格读取只对 ENOENT 放行空库，读失败或 JSON 解析失败均在任何写入前拒绝；保留共享队列与只读启动降级。章节没有 DOM 锚点时复用原文页导航，挂载后才通知宿主；没有当前论文或合法页则不宣告完成。真实浏览器发现 offsetTop 属于外层 offset parent，直接作 scrollTop 会多滚工具栏高度；落页使用目标与容器可见边界之差。回归核对原始字节、附件、重启及原 session 别名，并覆盖 click/Enter/Space、等待加载、容器偏移和正常锚点路径。

### L-016：受管区追加必须保证下一次解析仍把原用户字节留在区外
- **Seen**：2（2026-12-05 #26 初次修复；同日 PR112 独立 QA 发现安装器 fallback 漏修并返工）
- **现象**：工作区技能部署遇孤立 BEGIN 时首次追加完整区块，第二次却把旧 BEGIN 与新 END 配对，删除其间用户指令；无有效 marker 时裁剪尾部空格/Tab 也破坏原字节。
- **规避做法**：按 marker 顺序配对，新的 BEGIN 替代尚未闭合的 BEGIN，使孤立前缀始终留在受管范围外；追加分支不裁剪用户原文。回归需通过真实临时文件连续部署两次，核对原字节、写入次数与 mtime，并覆盖跨模块并发和原子 rename 失败后的恢复。
- **降级分支教训**：共享模块通过不能替代公开入口验收；安装器在 `--repo` 目标包缺少共享模块时会执行独立兼容合并。修复前须搜索同类 marker/trim 逻辑，回归用临时包布局自然覆盖 module/fallback 两路的孤立 marker、LF/CRLF、BOM、Unicode 与尾部空白，连续安装两次核对区外字节和零写入。证据：PR112 返工新增公开 CLI 回归，旧实现 32 PASS / 5 FAIL。

### L-017：XML 文本解码必须保留 CDATA 边界，不能剥壳后统一反转义
- **Seen**：1（2026-12-05 #60）
- **现象**：Atom 的 title、summary、author/name 共用文本清洗路径；剥掉 CDATA 后统一解码会把其中的 `&lt;`、`&amp;`、数字字符引用改成其他字符，混合文本或相邻 CDATA 还会遗留边界标记。
- **规避做法**：先分段保留 CDATA 原文，只对段间普通 XML 文本解码一次，拼接后统一压缩空白。通过公开解析、检索、订阅及按编号入口验证同一 fixture，同时重读真实临时存储中的元数据；保留普通实体、嵌套实体字面量、相邻区段、非 ASCII 与空值正对照。此路径仍限于当前支持的一层 Atom 文本，不宣称支持任意嵌套 XML/XHTML。

### L-018：逐页取证失败不能产出无条件的整篇评分
- **Seen**：1（2026-12-05 #52；`scripts/quality/score-layout.mjs`、`scripts/test-score-layout.py`）
- **现象**：两页合成 PDF 的第 2 页原生文本提取失败后，CLI 只写 stderr 并跳过该页，PDF 分母与布局分子同时缩小，仍 exit 0 且四项文本指标均为 1，无法从 JSON 区分完整评分与成功页子集。
- **规避做法**：逐页保留失败身份并继续收集所有失败页；任一页失败即以非零退出和机器可读 `incomplete` 拒绝输出整篇指标。失败页不能按合法空页处理，成功空页的零分母继续为 `null`。回归从正式 CLI 穿过真实 PyMuPDF 桥接，仅在测试子进程的原生文本提取处注入故障，覆盖首/末页、多页、全部失败、原桥接错误协议及解除故障重试，并保留完整两页和空页对照；不复制评分公式或改动共享桥接来模拟通过。

### L-020：带值选项必须先拒绝空值和下一项选项，再执行 shift
- **Seen**：1（2026-12-05 #54；`scripts/install.sh`、`scripts/test-release-safety.mjs`）
- **现象**：Bash 安装器只检查剩余参数数量，将 `--profile --dry-run` 的预览标志吞为 profile 名称，进入真实下载流程；`--version`、`--dsh-home` 的同型解析也存在相同缺口。
- **规避做法**：在三个分离值分支共用缺值检查，空值或以 `-` 开头的下一项在环境探测和副作用前 exit 2；保留等号形式、位置版本及合法 dry-run。回归执行真实入口，先逐项核对 PATH 替身确实命中（Git Bash 使用 `/c/...` 路径），再记录命令调用与临时 HOME、显式 DSH_HOME、暂存目录的清单和文件 SHA-256；仅有退出码或替身文件存在不能证明没有真实下载。

### L-021：聊天 Enter 发送要先判定输入法边界，再取消默认行为和清草稿
- **Seen**：1（2026-12-05 #117；`scripts/test-reader-bridge.mjs`）
- **现象**：两个独立聊天 textarea 只判断 Enter 与 Shift，输入法确认候选词时提前提交、清空草稿并重建节点；`compositionend` 先于确认 keydown 时，`isComposing` 可能为 false，但 `keyCode` 仍为 229。
- **规避做法**：两处发送回调复用无状态按键判断，同时排除 `isComposing` 和 `keyCode === 229`，在判定后才 preventDefault 与进入原发送流程，避免新增“吞下一次 Enter”的状态。回归从完整应用渲染的真实节点输入，核对两模式的请求次数、完整文本、草稿、节点身份及默认行为，并验证继续编辑后普通 Enter、Shift+Enter、字母键和按钮对照。DOM/VM 自动检查不代表真实 Windows IME 或 DSH 宿主原生输入框验收。

### L-022：重译恢复要保存任务意图，并区分本轮完成结果与历史缓存
- **Seen**：1（2026-12-05 #114；`scripts/test-retranslate-resume.mjs`）
- **同任务返工（不重复累计 Seen）**：并发 worker 因写盘失败中止兄弟请求时，保留首个非取消错误；内部 AbortError 不能盖过 checkpoint/cache EIO，真实用户暂停仍按取消处理。回归必须越过真实 flush 时间门槛，分别注入写前断点与缓存提交故障，检查订阅者错误、解除故障后精确补齐和真实缓存。原 L-020 与在途安装器不同根因共号，本条改为 L-022，不合并 Seen。
- **现象**：恢复时以缺省的 override 覆盖持久化 `retranslate`，历史译文被当作本轮完成；仅补回重译标记又会重译已经完成的部分。
- **规避做法**：未显式覆盖时保留任务意图，在共享 AI 缓存提交前原子记录本轮结果；恢复只有在记录和实际缓存文本一致时才复用，写前记录成功但缓存失败时仍重试。旧断点没有本轮记录则保守重译，不猜测旧缓存归属。以不同 PID 的真实 manager→AI→store 流程验证暂停和运行中冷重启、部分完成、失败、并发、缓存写失败、作用域、标题与显式重译；回读真实缓存，不能只断言状态为 done。

### L-023：完整归档读取笔记失败必须拒绝，不能把错误当作合法空库
- **Seen**：1（2026-12-05 #114；`scripts/test-reader-bridge.mjs`）
- **源层返工证据（不重复累计 Seen）**：DB 无译文时，`trans.json` 是有效迁移源，完整归档的 strict 必须经 `readTrans` 一直传到 JSON 读取；EIO/坏 JSON 必须在迁移及源文件改名/清空前拒绝。已有 DB 译文不读取无关 legacy 文件，ENOENT/空 entries 和普通调用保留兼容。正文重建同样传播 text/OCR/版面来源的实际读取错误，不能把缓存缺失后的降级当完整成功。真实 API 与未修改按钮验证错误保留、零新增下载、源字节/迁移状态/他篇保护及解除故障后逐字恢复。
- **同任务返工（不重复累计 Seen）**：完整性约束覆盖研读笔记、批注、译文、高亮及正文模型所有独立读取边界；JSON 源层和文档单飞均需保留严格读取身份，实际 I/O 错误拒绝，只有 ENOENT 可当合法缺失。以真实按钮分别检查 annList、transAll、notes.json、doc.json 故障的下载计数、中文提示、原文与译文内容、无故障重试和其他论文不变；无源 PDF 的合成缓存证据不外推真实文库损失。
- **现象**：`paper.exportMarkdown` 将研读笔记 EIO 吞成空数组，前端下载缺失笔记的 Markdown 并提示完整成功，屏幕和源数据库仍有笔记。
- **规避做法**：完整导出传播笔记读取错误，复用前端失败反馈；合法空库仍成功。回归同时覆盖同 ID 编辑、笔记和批注内容、单次读取故障、源笔记保留及恢复重试，并执行真实应用按钮 handler，核对 Blob 内容、下载次数和中文提示，不能只测后端异常或复制按钮实现。
