# QIAN-35 / GitHub #8 配置并发保存候选

日期：2026-12-03 至 2026-12-04。状态：本地开发与验证完成，候选待独立验收；精确交付身份由原生报告核验。依据：[Issue #8](https://github.com/qianxi-00/dsh-paper-workbench/issues/8) 的固定快照。输入 commit `40f4d9750c2cfb77b93652d434e00fa76ac30e5f`、tree `5bae910ae148f6c1a30205f68c813479fbd03c44`；候选分支 `agent/fix-config-patch-race`。[计划](../plans/2026-12-03-config-patch-race.md)。

`store.setConfig` 原先在并发请求中分别读取旧缓存、合并并整份替换文件。单独排队文件写入仍会保留旧快照；两个 API 又提前展开 OCR、AI、Obsidian、网络、订阅及数据库配置，造成第二层覆盖。

候选在 `globalThis.__pbStoreShared.configChain` 中串行读取、构造 patch、合并、原子落盘和缓存提交；跨 query-string 重载实例共享这条队列。对象 patch 保持原契约，函数 patch 在锁内接收当前配置。`settings.set` 和 `ai.settings.set` 都在函数 patch 中规范化，回调避免再次调用配置读写入口。写盘失败不提交候选缓存，队列吸收失败后仍可处理下一次请求。保留 `0600` 创建、临时文件原子替换、凭据脱敏和显式清除；跨进程锁与数据库后端切换生命周期不在本单范围。

新增 `node scripts/test-config-concurrency.mjs`，已接入 `npm test`，使用临时数据根与合成数据。覆盖同段不同字段、store/API 混用、两种 API 混用、模块双实例、未提交时读取、writeFile/rename 故障回滚及恢复、规范化失败恢复、凭据清除与脱敏、临时文件权限。夹具关闭 Obsidian，不使用真实模型、OCR、外部数据库或网络。

已验证的红绿证据：

- 固定基线的原探针：API 并发 10/10 exit 1，其中 8 次 patch 丢失断言、2 次 Windows rename EPERM；store 并发 10/10 exit 1，其中 9 次 patch 丢失断言、1 次 rename EPERM。串行 API/store 各 10/10 exit 0。证据 runner 对非断言型 EPERM 另报 exit 1，原始断言及失败日志均保留。
- 新定向回归在未修复产品上 3/16 通过、13/16 失败；只修 store 队列后为 7/16 通过，仍有 8 项 API 子测试失败。完成两个入口后 18/18 通过（含后补的凭据及权限保护项）。
- 修复工作树上的原探针：API/store 并发与串行四组各 10/10 exit 0，文件和共享缓存一致。
- 九项相关 suite 的本地十轮合计 90/90 exit 0，无跳过：配置并发、store、标注/UI、安全、宿主认证、订阅缓存安全、代理、数据库协议、AI。每轮使用独立临时环境；定向回归每轮 18/18。

首次完整 `npm test` 被证据 runner 的 300 秒总时限中止，记录 `exit=null, signal=SIGTERM, error=ETIMEDOUT, durationMs=300172`；中止前无断言失败，旧版重放已到第十轮。总时限只在仓库外 runner 延长，未更改测试断言；随后一次误启动旧时限的运行被主动取消，延长运行又因 Orca 重启未留下终态，均不计通过。2026-12-04 确认没有残留测试进程后，完整重跑并改用实时写日志，避免缓冲输出随中断丢失。

完整重跑 `npm test`（含 posttest）exit 0，耗时 411.424 秒，无失败记录；Python 质量 10/10、自检、中文 PDF 任务 6/6、批量版面 1/1 均实际执行。14 项 SKIP 为 Obsidian 状态与检索、真实库样例及缓存/目录三项、三项本机 PDF 样例、六项 arXiv/OpenAlex 检索和下载、OCR 真机联调。网络由隔离 runner 显式拒绝，未配置真实 OCR token，不将跳过计为真实服务验收。

`node --check lib/store.js`、`node --check lib/index.js`、`node --check scripts/test-config-concurrency.mjs` 和 `git diff --check` 均 exit 0。源码和测试内容哈希与本地十轮、完整重跑一致；新增测试只接入一次，文档相对链接均存在。

Git 交付前置条件：以 `Qian Xi <1964055097@qq.com>` 提交并推送候选分支；精确提交 SHA/tree、提交后原探针四组复验、远端分支头、输入祖先关系、干净工作树和原生报告回执由仓库外交付报告记录。这些前置检查全部通过才签发 Dev PASS。下一阶段由 leader 发起独立 QA、CI 及受控合入；本记录不提供这些阶段的通过结论。
