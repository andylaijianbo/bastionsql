# Review161：空库检查已返回失败但真实SQL仍在运行

## root实际证据与完成标准

160固定工具28/28与CLI13/13全绿，不覆盖在途SQL。root在自己新建且最终真实停止的隔离PG做两次inline实验，不修改源码/测试文件、不操作其他库：

1. 先持pg_class锁再调用检查，400ms约416ms拒绝在connect阶段，实际无剩余backend；只能证明阻塞连接收尾，日志root-160-empty-check-blocked-sql.log。
2. 为真实SQL实验，在安装版本Client.prototype.query仅给本次helper自己的真实identity SQL完成后加一道门闩：实际结果原样返回，实际blocker在自己的隔离PG锁pg_class，然后helper真正执行原counts查询。没有mock SQL结果/close或进程退出。检查400ms预算约414ms报emptiness check exceeded deadline，endFailure=false，却实际pg_stat_activity看到该backend active/Lock/relation；100ms后仍同状态。解除自己的锁并真正end两管理Client和stop自有PG，命令自然exit0。日志root-160-empty-check-inflight-sql.log。

源码statement_timeout=connectBudget*4，Client.end确认客户端连接结束不能证明数据库正在执行的语句已经停止。400ms实验只证明返回后仍在途，不说已超过1500ms关闭宽限；正常大预算乘4则可能远超过关闭宽限。需要保留真实SQL生命周期证明，不能以endFailure=false当全部结束。

## 修改授权与验收

- 原107继续唯一修改pg-backup-tools的assertEmptyTarget/endClient/restoreDatabase必要共同期限与在途SQL取消收尾，以及tests/pg-backup-tools必要实质验证和161证据。其他helper、生产、公共harness、159main与157fixture冻结。
- 实际server statement_timeout不得乘4放大操作预算；所有新SQL仍先检查deadline/cancel再开始，剩余预算严格使用。真实在途query promise/失败不丢弃，过期/取消主动停止并在唯一固定关闭宽限内确认查询结束，再真实结束自有Client。
- 主业务deadline过期仍失败；实际SQL或连接结束无法确认也明确失败，主要错误和清理错误全部保留。不得用socket/end promise/统计清零代替在途SQL结束，不吞取消失败，不能靠扩大测试预算造绿。
- 管理取消连接如果需要，必须有自己的归属、连接/TLS策略、预算、真正结束与敏感信息保护；不能改global env或全局终止其他backend。库锁仅测试自己独占新PG，不锁共享默认测试服务/用户库。
- 必要真实负向以identity已真实完成后卡住原counts查询为准，操作deadline与操作中取消都验证实际SQL已结束，自己的backend最终消失，源/目标无写入。门闩可以截获调用但必须真正执行原SQL/真正close，不mock结果或关闭事件。原连接失败/预取消和28项保留。
- 先向root报告与158测试的协调状态。158当前只私有TLS检查，若已运行不要并行变工具源码；停止当前实验并确认自有资源结束后再修改。159只准备main，不执行最终，最终源冻结后root再通知两个专用包运行。
- 实现完成定向新增真实场景一次，然后最终helper相关整包一次新日志，0fail/cancel/skip、自然结束、自有PG停清、源冻结。未变全unit/默认PG/UI不重跑。旧160绿与原所有失败保留。

## 状态

root先写本MD再交原107，正式工具及G1仍未验收，全部G0–G6保持。158准确TLS、159完整迁移恢复和147最终阶段统一仍不可缺。
