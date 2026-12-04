# 第二十二轮：PostgreSQL 关闭真实性与探测期限测试

2026-10-04。范围分配：P04/P05/P06 交 PG Store DeepSeek；H07 交 harness DeepSeek，不互改文件。

## P04 [P1] close 返回成功，但在途事务仍能提交

主代理真实 PostgreSQL16.14 复现：`closeTimeoutMs:50`，开启事务写 consumer 后停在 gate；await store.close() 返回，此时 poolStats 为 totalCount1、idleCount0、closedtrue；释放 gate 后事务仍成功提交（`transactionCommittedAfterClose=true`）。当前仅打印“退出进程时关闭剩余连接”，没有真正完成关闭，也缓存了这个成功 Promise。

要求：明确正常等待和超期取消。close 总期限覆盖 ready、等待连接、探测及事务；超期后终止/销毁本实例拥有的在途 client 并撤回事务，不能成功返回后仍允许提交。监听在用 client 的 error/end，避免闲置事务被服务器终止时触发未处理错误。失败不能缓存永久成功，须拒绝并支持安全重试；close 并发一致、迟到连接无新工作。不要读取/删除其他实例的连接。真实 gate 测试验证关闭后无提交、池计数归零、重试与无未处理拒绝。

## P05 [P2] 错误映射不能猜应用异常

当前 mapDatabaseError 仅看到 message 中 timeout 就转换，即事务 fn 自己抛出的业务 Error 也变成SQLAPI_TIMEOUT。第十五轮要求保留应用错误原对象和类型。将转换限制到数据库连接/查询边界，事务业务 callback 的异常原样传播；含 timeout 文本或伪造五字符 code 的业务 Error 不得误判为 driver。真实客户端查询超时仍正确归类。

## P06 [P1] 公共构造器的预算配置须严格验证

max、connectTimeoutMs、queryTimeoutMs、idleInTransactionTimeoutMs、closeTimeoutMs 及 pg 同名参数目前用 Number/defaults 或直接转交，显式0/负数/字符串能静默回退或关闭期限。schema 也应拒绝超过PG63字节的标识。在创建 Pool 前拒绝非法类型、非有限值、零/负数/过大值、互相矛盾的预算；显式参数不可取消“有界资源”保证。补构造器测试，不依赖未来server配置来掩盖独立模块的问题。

## H07 [P2] 探测超时测试把正常 initdb 速度当作固定前提

主代理运行最新 harness-lifecycle，前11项通过，第12项失败：测试总启动期限3000ms，实际在initdb超过期限，断言却必须为version probe。根代理同机真实集群启动可能超过10秒，其他代理同时使用临时PG时更慢。

要求：不靠“正常启动一定小于3秒”。用有界但足够正常启动的总期限，同时使用独立探测短期限或在到达probe后控制卡住/取消；确实验证probe挂起能释放client/服务器/目录。早期初始化被期限终止另有独立测试，不能删掉或只接受任意异常来冒充probe路径验证。完成后给稳定全套结果；主代理本次未通过，不计验收。

## 主代理数据库复测

`npm run test:postgres -- "tests/integration/pg-store*.test.js" tests/store-contract/postgres.contract.test.js`：真实PG16.14，45 tests，41 pass、1 fail、3 cancelled、0 skipped，退出码1；自有集群清理成功。16项PG共同契约、迁移/外键/历史不可变/双实例发布/审计撤回通过；P04新关闭测试失败，后续失败关闭重试/业务异常/预算测试被取消，不能算通过。该运行发生在P04/P05/P06修复中，等待实现稳定后复测具体失败套件与受影响范围。
