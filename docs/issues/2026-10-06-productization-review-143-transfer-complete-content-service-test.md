# Review143：107真实迁移测试不可省略内容与调用验收

## 当前新测试复审

pg-store-transfer.test.js尚在实施，不视为提交。当前SQLite迁移用seedSnapshotSource示例datasource host=db.internal，仅逐collection数量加apis/credentials内容比对，datasources跳过数量；源审批/releases/bindings/accounts/timestamps/audit/invocations全内容未比较，目标不创建真实服务调用。finally sqlite/target.close.catch空吞。以上均违反原107第2/5/6条，不得用另一个PG备份恢复的实际调用代替SQLite迁移后服务调用。

## 同原107范围内修订

- 实际可调用的SQLite正式源fixture由服务/合法对象关系构造，数据源连自己的真实业务PG表，发布、binding、consumer credential连贯；保留>100两种历史。迁移后target key真实解密，启动新真实服务且原消费凭据真实HTTP业务调用通过。
- 13collections全部数量及ID/timestamp/业务字段完整比较；datasources仅connectionEnc允许重加密差异，解密后的连接相等；其余字段与datasource数量都核验。审批/发布hash/versions/token摘要/历史完整保留，不能仅两表比较推断全部内容。
- 所有Store/server/child/database/temp finally主要失败与关闭失败同时可见，不使用catch(()=>{})吞；异常路径关闭顺序不阻塞DROP。复用既有有界规范，不扩大预算。
- root不会在源码未冻结前重跑此包。原107错key、非空目标、未来版本、真锁短budget/cancel、坏dump回滚、备份不覆盖等负向仍全部保留。不同入口的验收不能互代。

## 状态

先写MD，交原107 DeepSeek，生产和公共helper冻结，需扩范围先报告。G1未通过。
