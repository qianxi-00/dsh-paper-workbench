# 配置并发 patch 修复计划

状态：本地实现与验证完成；精确 Git 交付及原生报告核验作为交付前置条件。日期：2026-12-03，2026-12-04 续接。依据：[Issue #8](https://github.com/qianxi-00/dsh-paper-workbench/issues/8) 固定快照；输入 commit `40f4d9750c2cfb77b93652d434e00fa76ac30e5f`、tree `5bae910ae148f6c1a30205f68c813479fbd03c44`。

目标：同进程成功保存的独立配置 patch 都保留，磁盘与共享缓存一致，失败不提交候选缓存且后续请求可以继续。跨进程锁、数据库后端切换生命周期、宿主部署与发布不在本实现范围。

调用链已确认：`settings.set` 和 `ai.settings.set` 都调用 `store.setConfig`；前者对 OCR、AI、Obsidian、网络、订阅和数据库提前展开旧配置，后者提前展开 AI。`store.js` 只有共享缓存，索引与会话已有跨 query-string 重载共用的 Promise 队列模式。

实现范围：`lib/store.js` 增加共享配置队列，内部读取供同一临界区复用；`setConfig` 兼容对象 patch，并接受在队列内根据当前配置构造 patch 的异步函数。`lib/index.js` 将两个设置入口的规范化与旧字段合并移入该回调，保留权限、原子替换、凭据脱敏、清除语义和提交后副作用。测试放 `scripts/test-config-concurrency.mjs`，接入 `package.json`，证据摘要归对应任务记录。

- [x] 从固定 Issue 正文提取未修改探针；API/store 并发与串行各运行 10 个独立进程，记录基线失败及对照。
- [x] 先增加 store、同段 API、混合入口、模块重载、写入未提交时的读取和可控写盘失败回归；运行并确认实际红灯。
- [x] 先修复 store 共享事务，再让两个 API 在该事务中构造 patch；对原探针和定向回归验绿。
- [x] 执行相关安全与功能回归、完整 npm test（含 posttest）及本地十轮回归，记录真实跳过项和首次失败，不放宽断言。
- [x] 核对语法、diff、身份，明确 Git 交付前置条件：提交并推送当前 `agent/` 分支，验证 exact remote HEAD/tree 与输入祖先关系；完整报告在仓库外保存并按协议发送原生完成回执。只有这些检查成功后才签发 Dev PASS，具体结果以报告为准。

验证使用随机临时数据根、关闭 Obsidian 和真实 AI/OCR/VL，原探针禁止外网；凭证只通过既有 env helper 注入必要子进程。失败只撤销本修复提交，不回灌旧用户配置。开发 PASS 之后仍需 leader 发起独立 QA、CI 和合并，不代表这些步骤已完成。

执行结果及中断原因见[任务记录](../tasks/2026-12-03-config-patch-race.md)。
