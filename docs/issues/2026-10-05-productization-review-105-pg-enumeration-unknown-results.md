# Review 105：进程查询失败必须保留未知状态

## 完成标准

延续104原要求，不增加产品功能：真实进程枚举超时、非零退出、信号终止或不可解析输出都不能证明没有进程；删除前必须有成功、完整的查询结果。失败保留本次目录与ownership，后续可重试；助手继续有界且回收。

## root实际复现

2026-10-05在隔离Node进程里替换child_process.spawnSync返回受控结果，并调用当前真实导出的findOwnedProcessIds（未创建或删除目录）：

- error.code=ETIMEDOUT、status=null、signal=SIGTERM、stdout空：返回[]。
- status=1、stderr=enumeration failed、stdout空：返回[]。

源码在Windows及ps两个分支都排除ETIMEDOUT错误，又未校验status/signal，因此104已有“adapter直接throw”负向无法发现真实助手失败被吞掉。root完整PG运行尚未结束；该测试绿色也不能替代此已复现缺口。

## DeepSeek V4.1 Flash修改范围

仅scripts/lib/postgres-harness.js、tests/integration/harness-lifecycle.test.js、本包证据MD；不改runner、Store、生产代码、node_modules或删除他人目录。

1. 两个平台的真实spawnSync结果都要求无error、status===0、无signal，失败抛安全错误；不能从部分stdout推断查询完成。
2. Windows枚举输出非空行必须完整正整数PID，不用parseInt接受123junk。ps输出按既有格式解析，失败输出不能静默转成空集合。成功空stdout仍是合法零进程。
3. 补真实findOwnedProcessIds入口的受控timeout/nonzero/signal/malformed失败与成功空结果；同时至少一个公共stop负向使用该真实helper产生失败，验证目录保留/ownership与成功重试。不是仅注入throw的adapter。
4. 保持marker范围、自有child close、有界助手和自然退出；不要放宽预算或删除已有断言。
5. root当前完整默认PG先完成保留事实，不在正在运行时改源码。完成源码审查与测试设计可先进行；收到root明确当前完整结束后再改。本包交付只需专用测试+probe，root会运行最终一次默认完整验收。

实现者完成后写命令/数量/退出/清理证据，立即结束，不重复循环测试。
## 105实施中root边界补充

root已独立确认timeout/nonzero/malformed Windows结果现在抛错，成功空结果仍[]。但在隔离Node进程临时模拟platform=linux、真实findOwnedProcessIds收到status0/stdout="123\n"时仍返回[]：ps行只有PID没有command，缺少原格式必要字段。请按本包原“不可解析输出拒绝”要求拒绝缺command行，并在当前平台可运行的受控parser测试中覆盖POSIX分支；无需真实Linux机器、不扩大功能、不再跑额外完整默认PG。105专用当前正在跑可正常结束，改后只重跑新解析负向，root最终完整默认包含最新源码。
## 105专用实际失败（实施者日志）

`.cache/review/deepseek-105-lifecycle.log`：22项21通过1失败，0skip/cancel。第19项期望still reference，实际为原生stop在1500ms未结束；该错误优先保留符合安全要求，但测试未稳定进入指定marker拒绝分支。不要放宽正则同时接受任意超时，不要扩大预算掩盖负向。请把原生自有PG正常停止作为独立有界准备（使用现有自有child/stop helper），完成后再进行公共stop的短期限marker负向；证明自己child确实关闭、marker仍引用、目录/ownership保留及正常重试。只重跑该失败项及新增parser负向即可，root最终完整默认PG涵盖22项。生产stop的安全失败优先级不得因测试改写。