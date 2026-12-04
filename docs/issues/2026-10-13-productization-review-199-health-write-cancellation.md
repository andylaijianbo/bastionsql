# Review199：健康写入的实际期限与错误收尾

日期2026-10-13，同单一task198执行，root复审。与198复用任务实际取消设计可行，但健康读取197保持已验收语义。G2仍未整体通过。

## 新增真实证据

.cache/review/root-198-health-write-timeout-diagnostic.log：自有embedded PG/隔离schema/正式Store协调池+health。先写unhealthy/run1，自己Client持该健康行FOR UPDATE，health.record healthy/run2使用单调deadline400ms。实际INSERT等待SQL observed active/Lock与该确切自有PID。650ms观察：函数仍未返回、PID仍active/Lock；解除自己的测试锁后738.3538ms才返回deadline错误，原健康状态仍unhealthy。两个实际加载源码前后hash相同：health.js83399B7E2D57B9DB1B6504A09DD39D9DA5CD20D65CA774271FC5A23A0DB72DBC，shared.js6FB05F7B9A031CF4A4B4A25C155E1254ABEBD9E16C0D12F99351E1562152784C。最后所有自有资源结束、OWN_CLUSTER_STOPPED、自然诊断exit0，不是deadline符合通过。

## 已核实路径

record先SET statement_timeout固定10000，然后exec按本轮剩余做客户端queryBounded；超时catch继续把ROLLBACK排到还在等锁的INSERT后，并用完整statementTimeout等待。由此整轮400ms耗尽后函数仍等待、真实SQL未停止。事务不提交保护是正确的，本包不能削弱它；但只证明不提交不足以证明有界任务/关闭。

## 范围与完成标准

在198现有授权cluster窄支持基础上，明确授权cluster/health.js/shared.js必要内部帮助及真实相应测试，若需要server health任务传可信取消能力可最小调整。没有共同deadline的其他调用默认语义保持。不要修改DDL/迁移/身份发布/MySQL/包/公共harness/tools/fixture。

- 写入的源行锁/job fence/实际INSERT/COMMIT必须同一单调剩余预算+取消约束。数据库自身要实际停止卡住SQL，客户端超时后不排队等普通10秒ROLLBACK。对于未知/尚在执行的连接，真实有界取消/销毁/结束再声明完成，不复用其事务状态；控制cleanup可以有明确短预算，但不能自动恢复完整查询预算掩盖整轮失效。
- 源→job→health锁顺序、指纹重新检查、job当前running/run_id线性化、取消/过期后无提交、stale/disabled/deleted视图都保持。恢复/本地SET约束不污染后续普通协调查询；成功时预算正确复原。
- 真实deadline及真正中途abort两条验证：SQLactive/Lock被观察且测试锁仍保持，调用有界失败、确切自有query/backend结束、旧状态未改；不得释放锁才验收或省略后台状态。不把前置abort当中途。保持原25项全部要求及198新任务矩阵。

将本新增实际诊断与最终结果补入198证据，另可写docs/issues/2026-10-13-review-199-health-write-cancellation-evidence.md。保留真实失败原始日志、source hash、数量/自然退出/自己的资源确切结束。性能191/最终完整回归仍随后必需。

禁止提交/push/部署、终止未知PID/删除未知目录。root当前无活test session，本scope可接续198做完后一起完整交付，避免多代理同时写。

