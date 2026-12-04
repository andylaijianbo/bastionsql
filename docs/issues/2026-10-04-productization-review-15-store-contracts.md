# 第十五轮：三种存储共同验收，不以跳过掩盖差异

2026-10-04，独立合同编写过程中提前复审。tests/store-contract/contract.js 当前允许按backend expect配置跳过 duplicateId/duplicateRelease/读取隔离，SQLite读取隔离因队列死锁跳过。记录未完成诚实，但不能作为最终G1验收。

## C01 [P1] 同义语义与全部执行

- 去除后端差异产生的skip配置。业务期望不由实现自己声明是否支持。
- SQLite单连接把读排队属于允许的隔离实现，不要用“事务没提交前await读返回null”的测试导致死锁；改为启动外部读并观察尚未返回，然后提交/回滚，验证返回已提交数据或null。memory/PG可读旧状态，测试表达“不能看到未提交数据”，无需要求所有实现都不等待。
- memory/sqlite重复create必须拒绝，不覆盖任意已有consumer/candidate/account/credential/token/binding/approval等id；apis.upsert合并例外。合同覆盖具体安全对象，不只consumer和release。候选/账号id等身份字段update不可偷偷改变主键关联。
- 三者filter/order/limit是统一合同（明确at或createdAt及tie-breaker），禁止设置每实现不同的期望来绿测试。对空filter、0/负数/非整数limit先规定严格参数语义后统一。
- 读取返回值与写入输入深复制都有合同，尤其roles/allowedFields/definition/details；写队列期间修改输入不改变已提交值。
- 事务内部调用方抛Error应保留Error以供正常应用处理，只有驱动错误才映射；现在PG transaction合同要求 /contract boom/，不能映射成genericSQL失败后删除此断言。

## C02 [P1] 测试失败仍释放资源

postgres.contract.test.js 的 store.ready失败catch必须先close store再drop schema/end admin，不能留下pool和probe；成功dispose各阶段用finally让drop失败也释放admin。读取隔离测试用try/finally释放gate并等transaction，防断言失败卡住整个suite。SQLite临时目录清理只限自己创建路径并等close，符合既有目录保护。

## 分工

- PG Store代理负责合同测试（tests/store-contract/**）及postgres/migrations修复。
- G0 core代理负责memory/sqlite的输入复制、重复id保护和排序/filter共同语义；其修复优先级可置于R02..R08后，但不能遗漏；不能改contract文件，与PG代理通过根代理对齐。
- 规范要求已有review-02/review-09；本轮提供具体发现与替代测试。先失败证据再修复，最终三者0跳过才计入验收。

## 主代理实际失败证据

2026-10-04 10:28 UTC，`node --test tests/store-contract/memory.contract.test.js tests/store-contract/sqlite.contract.test.js`：32项，20通过、12失败、0跳过。memory7失败、sqlite5失败。具体为apis.list没有id顺序、candidates.list没有createdAt/id顺序、candidate.update可改变id、duplicate create不拒绝（memory），memory release.list反向排列、audit顺序/limit不统一。SQLite duplicate对象测试先遇到approval.create绑定参数3非法（当前fixture缺definitionHash，以及reviewer/role）；补合法完整审批fixture再测重复id，不能把不合法fixture当应成功输入；SQLite audit limit0未拒绝。读取隔离与输入copy的新共同合同已经通过，先前skip已去除。

上述失败分工不变：core修memory/sqlite，PG代理修合同fixture及PG差异；不能删掉失败断言或恢复skip。
