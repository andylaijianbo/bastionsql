# 第二十八轮：Store 网络超时与统一数据库边界

2026-10-04，延续review13与review22，仅G1 Store代理实施，其余代理不改Store文件。

## P07 — 已建立连接不再回答时，服务端超时不能约束本地等待

主代理在隔离loopback TCP服务中完成PostgreSQL AuthenticationOk/ReadyForQuery握手，随后不再回复SQL。createPostgresStore指定queryTimeoutMs=50/connectTimeoutMs=500/closeTimeoutMs=100；300ms后ready仍pending。当前init/runMigrations、q、transaction的BEGIN/lock/COMMIT/ROLLBACK、probe直接等待client.query/pool.query，只有server statement_timeout；网络黑洞时无服务器响应可交付超时。

要求：每次语句均有客户端实际deadline，不以server timeout替代；超时稳定分类、不泄漏SQL/params/driver message。超时后连接不可信，销毁且不能回池，晚返回不能继续migration/COMMIT/修改ready=true。迁移也使用同一有界query接口（允许修改Store migration runner），不是只修业务q。probe失败必须如实降readiness，close期间晚完成不能恢复ready。所有普通pool.query应显式取得并跟踪lease或有等价所有权证明，close必须覆盖非transaction和init中的连接。

所有await ready/checkout后重查closed/abort，事务callback返回后及COMMIT前重查；BEGIN失败不ROLLBACK未开始事务。保存用户业务callback异常原对象，只有数据库调用边界映射数据库异常。记录lastError和后台log只稳定code/category/phase，不保存任意原driver文本（其中可能有JSON password/token或连接详情），禁止正则仅替换postgres URL后宣称脱敏。

验收：上述已握手黑洞ready在预算后拒绝、无未处理error/引用残留；业务SELECT、锁等待、COMMIT及probe各有网络deadline（有意义的注入/代理测试即可，不冒充真实PG）；实际PG statement timeout、服务端断连、审计撤回仍通过；普通q await-ready/checkout与close交错不能新增SQL/提交。review22关闭重试和业务异常原对象测试仍必须自然结束且通过。检查有界清理后资源归零，不以process.exit强制结束掩盖问题。

范围：G1既有postgres.js、migrations/**、pg-store*.tests及必要新增同前缀tests；不改shared server/config/CLI/package/harness/cluster。不重复已通过且无变化的大套件；新增边界修复之后运行受影响真实测试，再最终共同契约检查。
