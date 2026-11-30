# Orca Loop v3 runtime 实施记录

2026-11-30，approved brief Scope A，基线 `f9220bd289a8d55d302871a3cd4dc63b2c9a49c6`。
本次只实现工具及 runbook，不触发业务自动化、GitHub 写入或发布。

1. CLI 公共边界先做红测试：竞争 claim/CAS、事件幂等、每轮一个 issue、锁恢复。
2. 实现 stdlib sidecar：短时进程锁、revision CAS、原子替换、持久 intent/outbox。
3. 红测试后实现角色状态迁移：严格 dispatch/attempt/SHA/tree，独立 QA 与 FAIL 回流。
4. 红测试后实现 env 边界：实际 Library env 数组形状、项目注册路径、受控 argv、最小子进程环境与脱敏。
5. 发布 gate 只调用 Scope B canonical helper；缺失即拒绝，不复制 canary 判定规则。
6. 六角色文档、原项目回归、范围检查、本地提交和外部结果报告。

测试只用临时目录、合成凭据和临时 Git 仓库。外部副作用适配器的观测必须来自 native gh/Orca；不接收用户 JSON 自证为 native 信号。
