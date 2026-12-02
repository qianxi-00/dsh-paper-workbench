# Orca Loop v3 runtime

本目录是 `scripts/loop/` 状态工具的执行 runbook。它只描述人工或受控 bot 如何调用状态工具和 native Orca/GitHub；本轮没有创建、启用或运行 schedule。真实运行时 sidecar 默认在 `C:/Users/15146/loop/dsh-paper-workbench/runtime`，测试必须传入合成临时目录。

## 固定协议

项目必须是 `github:qianxi-00/dsh-paper-workbench`，repo/setup 为 `0fb1cf81-9fa3-4b3a-b6f3-caf6af841f6f`，源 checkout 为 `C:/Users/15146/Job Coding/dsh-paper-workbench`；同名嵌套旧项目拒绝。state schemaVersion 为 `1`，每次写入带 revision，写路径为进程锁、revision CAS、临时文件 fsync 后 atomic rename。锁不能按 TTL 抢占：恢复前必须证明 holder 已死亡且锁文件未变化；外部命令结果不确定时保留 intent 为 UNKNOWN/RUNNING，先 native 对账，禁止盲重试。

唯一业务入口是每两小时同时触发的 `Open` 与 `Close`。入口身份由已登记 automation、leader fresh chat、唯一 event/run/round 和固定 snapshot 绑定。Open A/B 使用同一 snapshot 与 issue/PR inventory，各自新 bot chat 并行；leader 收齐两个结构化结果、按 fingerprint/title 查重后，最多创建一个组合 issue。Close 从既有 backlog claim 一个尚未拥有的 open issue，和 Open 是否产生 issue 无关；每个 Close round 最多一个新 claim，同 issue 永不重复认领。

已核实并固定六个 native bot ID：leader `a48e792a-ea6e-4e95-b1df-94d41693a724`、open-a `f933d449-c7ac-4dea-9a15-13f5fa76f682`、open-b `27c9d588-01f7-4e4f-849a-60d176babe0f`、close-dev（bot 名 `close`）`cffc9f8c-1bf2-49b7-944a-3e95f91a6a47`、close-qa `a322e28f-d6c6-4f60-b2ed-ca4d9dc70b2a`、close-release `9e1d7b00-520f-4b43-81c3-10fcbdd271ba`。固定 automation 为 Open `fa4aaefb-1cdf-44d3-ac9a-1aecdf165e2f` 和 Close `829dcef9-488b-4e54-95d4-63b7e03112a7`；二者当前 disabled，保持 disabled。runtime init 会拒绝未知/替代 ID。角色报告固定为 `protocolVersion: 1`，必须含 `runId/taskId/dispatchId/workerId/chatId/role/attempt/testedSha/testedTree`、`verdict`、`checks`、`evidence`、`notRun`、`nextAction`。PASS 需要所有 checks 为 success、证据非空且 notRun 为空。Open 通过 bot answer 收信；当 chat API 不提供原生 message ID 时，runtime 以已核验的 chat/task/report 内容生成带 `bot-answer:` 前缀的确定性 receipt ID，再进入 state/outbox；这不是 `worker_done`，也不接受 caller 自带 receipt。close-dev/close-qa/close-release 只能接受匹配 native dispatch 的真实 `worker_done`。task 完成只证明 worker 已结束，不能推导 QA PASS；QA FAIL 回到开发，只要仍可推进就继续，不设置轮次或预算上限；真实阻塞才持久化 BLOCKED。

## CLI 边界

2026-12-01 纠正后的静态启动标记、init 配置、native fresh-chat 证据与受控 test/prod/main PR 创建和丢回执恢复，见 [完整操作顺序](operations.md)。该文档与纠正测试优先于本页历史概述中“仅 caller 提供唯一 event”的理解；runtime 现在从实际 launch chat 确定性生成唯一 event/run/round。

Open 组合 issue 的正文由已核验的 `state.reports` 生成：finding 只保留去重后的不同 evidence 和可追溯的 digest/ref，snapshot 只写 SHA/tree 与 snapshot/inventory digest；完整 report、receipt 和 inventory 不复制进 GitHub，仍保存在不可变的 runtime `state.reports` 与本轮 snapshot 中。所有 issue/feature/promotion create 的正文都经 `--body-file -` 写入 stdin，不进 argv；正文加 `\n\n` 和 marker 不得超过 65,536 个字符，intent 落盘前、execute 进入 RUNNING 前和受控 transport 调用 gh 前都会检查，超限直接拒绝。

安装版 Orca 的实际帮助确认了 `orchestration send --from --to/--chat --type --body-file --task-id --dispatch-id` 以及 `worker-start --from --spec --worktree --agent --json` 的参数。运行时帮助确认以下公共命令和参数；除 `init/recover` 外的写命令必须带 `--expect`：

```text
node scripts/loop/runtime.mjs COMMAND --dir DIR --input FILE --expect REV
COMMAND: init show recover recover-assignment snapshot trigger claim baseline assign report resume intent reconcile execute candidate candidate-gate ack env-check
```

`reconcile` 的普通输入是 `{id}`；旧的、从未启动的 `PREPARED` issue-create 可在原 leader chat 后续回合使用 `{id,refreshPrepared:true,expectedKey}`，runtime 会先查询完整的 all-state issue 页面并把 ABSENT 证据带进同一 CAS。只有该证据仍匹配旧 key/marker 时才会重建当前 payload；恢复后使用新 marker 再次 `reconcile`，然后才以 `{id}` 执行。不要手工编辑 state，也不要用新 id 绕过 PRESENT/UNKNOWN/RUNNING/DONE。

典型人工续接顺序如下，`REV` 每一步都从上一条 JSON 的 `revision` 读取：

```powershell
node scripts/loop/runtime.mjs show --dir C:/Users/15146/loop/dsh-paper-workbench/runtime
node scripts/loop/runtime.mjs recover --dir C:/Users/15146/loop/dsh-paper-workbench/runtime
node scripts/loop/runtime.mjs env-check --dir C:/Users/15146/loop/dsh-paper-workbench/runtime --expect REV
node scripts/loop/runtime.mjs reconcile --dir C:/Users/15146/loop/dsh-paper-workbench/runtime --input reconcile.json --expect REV
```

`trigger`、`claim`、`snapshot`、`assign`、`report`、不可逆 `execute` 和候选 gate 都会读取 native Orca/GitHub 事实。issue/PR 写入仍由受控 `gh` argv 完成，marker 重试前必须查询；leader 才能写 Open 组合 issue。文档示例不能绕过状态校验直接执行 `gh issue create`、PR merge、workflow dispatch 或 release。

Close Dev 的输入与真实交付身份分开保存；已停止 assignment 的恢复由 `recover-assignment` 验证 full native exit proof 后保留为 INTERRUPTED。具体报告和恢复步骤见 [操作顺序](operations.md#逻辑轮次原生-worker-run-与完成回执)，本次修改及 RED/GREEN 证据见 [运行时恢复记录](2026-12-01-runtime-recovery.md)。

## 发布候选接缝

Scope B 的 canonical helper 是 `scripts/release-candidate.mjs`，协议为 `orca-release/v1`、schemaVersion `1`。runtime 只负责 candidate identity、assignment、SHA/tree/CI 关联、CAS/lock/intent/outbox；签名、candidate clock、registry/package integrity、Windows smoke、health 和 stable/close gate 必须由 canonical helper 验证。runtime 通过以下受控入口集成，helper 缺失或返回非零即 fail closed：

```text
node scripts/release-candidate-cli.mjs verify-state --state FILE --phase canary|probe|stable|close
node scripts/release-candidate-cli.mjs recover-dispatch --request FILE --workflow-sha SAVED_MAIN_SHA --not-before INTENT_CREATED_AT_ISO
```

`RELEASE_TRUSTED_KEYS` 必须由父操作者从独立 pinned 配置注入 child env，不能从 candidate 自证；`GH_TOKEN` 只由项目 env helper 按受控 argv 注入。recover 的 `CONFIRMED`/`PENDING` 仍是 `authorized:false`，只证明 dispatch 对账结果，不代表发布许可。零、多、冲突、缺 marker 或 UNKNOWN 均保持 UNKNOWN/BLOCKED，不能再次 dispatch。签名也不是 WORM：runtime CAS 保存完整已见 event digest 前缀，拒绝删除尾部、中间替换、分叉和旧 gate 覆盖。

发布链为 dev feature → 独立 QA → feature/dev PR → test promotion（实际 candidate QA）→ prod；开发与 canary 不持有合并长锁，merge/version allocation 串行。只有 exact SHA、verified tree 和六项必需 CI success 可进入 release。skipped/cancelled/unknown 均拒绝。失败 canary 必须用新 canary 版本重启 clock；未对账 stable/rollback intent 会阻止替换。baseline 是一次性 QA+canary 入口，需先由 Close round 建立 baseline 状态；本轮只提供入口和恢复步骤，不宣称已完成 24h 或真实发布。

## 凭证与安全边界

helper 只从现有 magpie Library 读取白名单名称，`env-check` 仅输出项目名和名称/布尔值。子进程使用受控 cwd、固定 argv、`shell:false` 和最小环境；不全局注入、不重启 Orca、不写凭证副本、不把 provider auth 从父进程传给 gh/Orca。缺少命令所需 credential 明确失败；测试使用 synthetic values。真实 close-qa/close-release bot ID 若未配置，init 和生产入口拒绝，不能回退旧 bot。

## 真实执行前置

父操作者报告四核心分支保护已配置六矩阵；本 worker 未独立查询，故只作为配置报告记录。独立 QA signer、release trusted public key、NPM_TOKEN、canonical release controller 进入 main 和真实 worktree registration 仍需确认。共享 owner 不能 self-approve。本轮不创建 bot、不改 UI、不 dispatch workflow、不发布、不关闭 issue、不启 schedule。六角色端到端和 baseline 真实结果尚未运行/验收。
