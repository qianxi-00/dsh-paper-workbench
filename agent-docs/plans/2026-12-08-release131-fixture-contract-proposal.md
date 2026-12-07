# v1.3.1 精确测试夹具来源契约 proposal

状态：proposed。2026-12-08。父事项 324，历史调查 411；关联 [PR175](https://github.com/qianxi-00/dsh-paper-workbench/pull/175) 与 [PR180](https://github.com/qianxi-00/dsh-paper-workbench/pull/180)。仅准备代码、测试与 Draft PR；需 Owner 明确批准安全门禁变更后才能合入或应用。独立 QA 尚须另行完成。

本次同步：同一 Draft PR181 从 head `16938d70725ad249f1d64a5e9d86dd38516ea1ef` 普通合并实际最新 `origin/dev` 的 `aa598701d3e64d70f4986a40cec6f7749cb4fdd4`（tree `2a741736c2fec43970806347b41a3ffcf1618e53`）。此前 base `cd05a45212f142196fdffc1dd2aa6b166605461d` 已成为历史，PR 原生对象的缓存旧 base 不能代替实际 dev。三份安全源码与回归脚本保持原 blob；仅保留双方教训全文并补充本说明。开发416/422与独立QA420/427的 PASS 仅覆盖各自旧冻结 tuple，不能授权或验收本次新 tuple；新 head 须重新完成开发验证、六 CI，再由唯一 Leader 另派全新独立 QA。Owner 尚未批准安全门禁例外，旧具体申请已因 dev 漂移撤回。合入的 OpenAlex 与 smoke 业务只属于当前开发基线，不进入任何真实旧发布候选；精确来源 pin、四路径白名单和应用授权边界不变。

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
