# Review195：有界读取返回后实际PG查询仍等待

日期2026-10-13。执行者同单一health194，复审root。属于190/193真实查询结束要求，不缩减业务目标。

## Root新增实际证据

.cache/review/root-194-health-store-read-fixed.log，实际自己的embedded PG/隔离schema/正式Store+registry。持自己datasources表 ACCESS EXCLUSIVE锁；pg_stat_activity实际读SQL active/Lock，记录该确切自有PID；round400ms。650ms后调用已返回deadline，但查询该PID仍是1，assert要求0失败。此处非“返回后立即观察”，已超过读期限约250ms；root finally解除自己的锁、关registry/Store/Pool/schema和PG，OWN_CLUSTER_STOPPED，自然exit1。由于断言在输出完整元数据前失败，该log没有源前后hash证明，不虚称固定源通过。

## 必须处理

194仍可先有界观察区分异步结束，但不能靠延长测试等待到Store普通30秒server timeout或解除测试锁才让后台消失。当前 boundedRead调用全局boundedQuery，client超时release(true)只证明本地放弃，PG后台在活跃Lock等待时可能未处理客户端断开；不允许据pool0宣称查询已结束。

允许190范围的最小boundedRead/getWithin内部修改，让实际数据库也遵守剩余整轮预算，并确认查询结束/连接归属。可在专用读lease为本次实际PG statement设置短server timeout或采用可验证取消机制；若设置session值，成功return前必须恢复普通预算，不能污染下一普通Store读；使用短事务SET LOCAL也要完整预算/rollback/关闭处理。不要修改G1公共工具/取消helper、普通Store全局语义、DDL/迁移、包/CI或绕过锁。剩余零预算/取消不启动新SQL；失败连接保留正确实际归属及结束状态。

保留真实池等待、实际SQLactive/Lock、锁仍持有时deadline返回、该自有query/backend实际结束、正向解密和Store实际close断言。声明的关闭要等待真实事件或PG确切观测，不能只改观测语句。记录root失败与最终25项（或新增准确项数）实际通过、src hashes、退出和全自有清理。

不动未知进程/资源，不提交/push/部署。原191性能仍待此包完成后的root验收。
