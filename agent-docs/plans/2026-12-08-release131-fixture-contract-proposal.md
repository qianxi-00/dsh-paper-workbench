# v1.3.1 精确测试夹具来源契约 proposal

状态：proposed。2026-12-08。父事项 324，历史调查 411；关联 [PR175](https://github.com/qianxi-00/dsh-paper-workbench/pull/175) 与 [PR180](https://github.com/qianxi-00/dsh-paper-workbench/pull/180)。仅准备代码、测试与 Draft PR；需 Owner 明确批准安全门禁变更后才能合入或应用。独立 QA 尚须另行完成。

本次同步：同一 Draft PR181 从历史 head `f10969d3e1d3ccac4bce4b923f2b9a8c4812d38c`（tree `319daca3ac5fb89fc541c04718da19233f183cf5`）普通合并实际 fetch 与原生 GET 一致的 `origin/dev`：`0527b97832f0be8dada6d0cf6f657f5900371625`（tree `2b0ee8e035c5282fca5dfaca8c14b0d25e557d34`，ordered parents 为 `aa598701d3e64d70f4986a40cec6f7749cb4fdd4`、`2461b0c55be742156bfdc99432a72d9cdd73f243`）。同步开发事项442关联父324、历史开发429和旧QA438；PR 原生对象的旧 base 字段不能代替当前 dev ref。三份安全源码及回归脚本保持原 blob：`scripts/release-candidate.mjs`=`0230eeea9221d0194deeec58a11a8d0109ae3554`、`scripts/release-candidate-cli.mjs`=`d2cad7508ef58c6206cc1d9a153cbae03fb916ec`、`scripts/test-release-safety.mjs`=`5749df962901d09b4974d428fc8d4c2e925d048c`；没有兼容修改。完整保留上游槽位回退修复、测试和 L-I46 教训；历史重号的流取消 L-032 最小顺延为 L-036，发布来源 L-032 原文保留，提案 L-035 的 Seen 仍为1。

历史开发429及独立QA438仅覆盖 head `f10969d3` / base `aa598701` / tree `319daca3`，其六 CI run `47909831506` 与 checkout `9c274f85` 只能作为历史来源；更早416/420/422/427同样仅覆盖各自旧 tuple。本次新 head/base/tree 须重新完成原版标准 npm test（含自动 posttest）、精确来源回归与新六原生 CI，并由唯一 Leader 另派全新独立 QA；本说明不预先宣告结果。新证据独立存入 `release131-execution/fixture-contract-sync-dev-0527b978`，所有旧卷保持只读。Owner 尚未批准安全门禁合入或应用，旧申请已撤回。新 dev 业务只属于当前开发基线，不进入任何旧真实候选；精确来源 pin、四路径白名单及应用授权边界不变。

## 已确认阻塞

PR180 的四个 controller 精确承接 PR175，但 main 仍使用旧 `scripts/test-loop-release.mjs`，其原生清单夹具没有 `total_count` 与稳定 row ID。新清单校验正确拒绝它。必要夹具不是既有四 controller 路径，逐提交校验、prod/main 最终树校验和签名 close 路径验收都会拒绝。将第五路径无条件放入白名单会扩大未来所有候选的信任范围。

## 最小例外

保留四路径白名单，另在共享纯校验器中固定一个历史转换；没有新 CLI 开关、环境开关、候选自报 key、外部策略文件或依赖。精确常量见 `scripts/release-candidate.mjs` 的 `RELEASE131_FIXTURE`：

- 仅 `scripts/test-loop-release.mjs`，普通 blob、mode `100644`。
- 仅从 `94d4e5214f40a0882e64a87ff40e80ee8f286aae` 到 `7f443fc05a5221a16aa6b61406646556ff28f304`；禁止反向、增删、其他内容或 mode/type。
- 仅 candidate `c8ba9ef26c3a283533d9e7edb9689f0a3ec6a0a6e31d06c9f804b264df929189`、prod `10cf48e87c07afce23843d2f5dbae5bfde36175e`、testedTree `5b66f8d7d0af44edcf0b1e5d9c4e61bb3b9b0a97` 同时匹配。纯函数的 candidate 参数属于调用方已经验证的上下文，不能代替签名候选验证。
- 生产客户端无条件自行 GET 固定仓库命名空间的 PR175、不可变 head `abb3ddde6c122032ffb22dee24fdf619d3e560c9` 与 merge `7ce8fdd2c443d769e3b86a684ce82ef0b06ee6a3`，而非读取调用方的 proof。PR 两侧 immutable repo ID 都须为 `1453594476`、full_name 正确、已合入 dev、head/merge 与 pin 相同；merge ordered parents 须为 PR base、固定 head。两个 commit 的 tree 都须为 `472ce3703e094319b4cddbca9546030f653973cc`；完整非截断原生 tree 中夹具唯一且 blob/mode 正确。

共享树校验继续检查重复路径与全部非 controller 差异。每条 first-parent 提交边、PR base→head 总差异都必须合法；先改错再恢复、合法转换后回退都不能靠最终净差异隐藏。最终 main 相对冻结 prod 的夹具差异必须仍为同一旧→新转换，而且 main 值等于 prior trusted main。普通 main-sync、后续 controller 修复与最终 tip 使用同一例外。其他候选、其他文件及缺失来源继续拒绝。

只有最终 main/prod 的差异含此夹具时，客户端才 GET 并校验固定来源。既有六原生 CI、完整 count/row-ID 清单、app15368、分支保护、双角色 pinned keys、签名与原生 issuer 门禁继续独立执行；本提案不以 PR175 来源 pin 代替后续 controller 自身的六项 CI。

## 签名事件与历史

新 close 事件若包含该夹具路径，还须由可信 release 角色签名完整固定 `fixtureSource` 描述，且 candidate/prod/testedTree 同时匹配；缺失、重复路径、额外文件、篡改 descriptor 一律拒绝。描述是签发者已核验来源的记录，不是授权凭据。工作流签发前与 canonical `verifyState(close)` 都执行独立原生来源 GET；已有 close 事件使用例外时，其 mainTree、路径数组和 descriptor 必须与本次原生观察一致。

没有例外的历史事件保持原契约。冻结 seq1–6 及 latest digest `15434a7664d7e41985ed474ee81d5e00e69870f2661b3aa4b162bd6a4154c560` 不改写。历史 issuer `47783135343/47792470635/47799729992` 的 GET404 来源完整性仍为 INCOMPLETE；旧签名链 PASS 仅代表原有限定结论。

## 验证与应用边界

回归穿过生产 `verifyMainSync` 的原生 GET 接缝，覆盖精确正例、错误 blob/mode/type、candidate/prod/tree、仓库 ID/引用、来源 parents/tree、截断/重复清单、其他文件、先改后恢复、逐边与最终树不一致、签名路径与 descriptor；既有生产恢复与签名角色测试继续运行。RED、完整 npm test/posttest 与精确新 head 的六 CI 结果在本轮独立证据 manifest 报告，不能将测试替身称为真实发布验证。

Owner 需决定是否批准这个精确的安全契约例外。批准后仍需独立 QA、精确 head 的六 CI 和新的 controller 来源冻结，另行审阅如何承接 main。旧 PR180 四文件 tuple 不得被本提案静默替换，后续 dev 业务不得进入旧候选；合 dev 也不代表获准合 main/prod、prepare/recovery、dispatch、签 close、publish/tag、版本补记或 cleanup。本草案未执行这些操作。

在尚未产生使用新契约的真实事件前，撤回 Draft 或在后续授权分支回退代码即可恢复默认拒绝。若未来已经签发含例外的 close，直接移除解析规则会使历史验证失败；届时回退必须保留该不可变历史事件的验签契约并另行审阅，不能删除或重签历史。来源 GET 不可用时应拒绝或报告待核验，不能退化为本地 JSON 自证。
