# Review179：工具独立验收与完整迁移恢复执行授权

## 已独立验证的范围

root已读取176最终实现、178要求及实际日志，独立运行当前固定源码：

| 检查 | root日志（.cache/review/） | 结果 | 实际时长 |
|---|---|---|---|
| helper完整包 | root-176-helper-independent.log | 31/31，0fail/cancel/skip，自然exit0，自有PG停清 | 49596.222ms |
| TLS公共备份恢复正负路径 | root-176-tls-independent.log | 5/5，0fail/cancel/skip，自然exit0；after等待自有TLS PG stop及目录收尾 | 46379.8047ms |
| CLI负向完整包 | root-176-cli-independent.log | 14/14，0fail/cancel/skip，自然exit0，自有PG停清 | 33792.9904ms |

root额外直接调用实际assertEmptyTarget，在自有隔离PG中于真实identity结果返回后持pg_class ACCESS EXCLUSIVE锁。锁前预热自己的观察语句，未改任何实现或测试文件：deadline800ms实际829ms拒绝；中途取消先观察自己的backend active/Lock后触发，实际205ms拒绝且CANCELLED；两次cancelFailure/statementSettlementFailure/cancelEndFailure/endFailure均不存在，观察自己的backend已不存在。全部自己的连接、锁、PG真实结束，日志root-179-pgclass-helper-boundary.log自然exit0。此结果补充真实pg_class边界，不能仅凭测试注释认为该边界不可验证。

固定9文件before/after记录root-176-tools-before.json与after.json，root逐字比较相同；完整SHA256以176实施证据表及本次JSON为准。旧失败与中间失败保留历史，最终成功不覆盖失败事实。177接受的main/private三文件hash仍相同。

接受176工具范围，保持冻结；不因此接受完整迁移恢复或G1，更不接受G2–G6。

## 给单一DeepSeek V4.1 Flash的当前任务

1. 读取本MD、173/175/177、147及实际当前main/private。工具/helper/TLS、157fixture、生产/sharedPG/harness/runner/package/locks/CI全冻结。
2. 现在授权运行完整固定main：`node scripts/run-pg-tests.js --embedded tests/integration/pg-store-transfer.test.js`。运行前后记录main/private/依赖fixture与工具SHA256；使用全新日志文件，不覆盖旧失败。
3. 不选择单项、不删断言、不skip、不放宽预算。需要完整实时WAL同key/异key13集合全字段、实际解密、原文件/WAL不变、新服务原consumer凭据真实SQL调用；完整PG源经公共backup到新空库restore后全部Store内容/业务数据及新服务调用；全部错key/future/nonempty/deadline/实际worker SIGINT/坏dump负向和资源归属收尾。
4. 本轮只运行与报告，不能自行修改源码。遇到任何失败，保留日志及本次资源状态、关闭可确认的自有资源，报告具体实际错误供root写新MD。不得因错误扩大范围或改工具。
5. 报告tests/pass/fail/cancel/skip、自然退出、实际耗时、原源与冻结文件hash、自己的PG真实stop/临时资源处理。未知历史资源和旧拒绝目录不得碰，无global install/commit/push/deploy。
6. 不运行unit/defaultPG/UI；root审查完整main结果后独立验收并依147执行最终阶段门槛。

## 总目标

G0已有接受；G1尚待完整迁移恢复与147最终检查；随后继续G2–G6全部当前可实现部分。企业配置、业务与实际部署决策最后，不把本包缩成目标完成。
