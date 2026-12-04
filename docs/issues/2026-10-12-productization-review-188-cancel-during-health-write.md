# Review188：INSERT等待中取消仍提交健康结果

## 实际复现（187修订进行中）

root读取当前health.js，hash 7F69E1A3CAB08B0E18D3E07AB7F44D630C49C53DC98E6A45CA6AFF95FB3A6B8F。record新增signal/deadline参数后，仍只在INSERT前assertLive；INSERT等待结束到COMMIT之间没检查signal，exec只取时间预算。

root实际自己的隔离PG/表/Client/Pool，直接调用真实record(entry,{signal,deadlineAt})；确认INSERT在健康行active/Lock之后，真正AbortController.abort，再释放自己健康行锁。实际signalAborted=true但recorded=true、get返回healthy，writeAcceptedAfterCancel=true。日志.cache/review/root-188-health-cancel-at-write.log，源码结束hash相同，全部自己的Client/Pool/PG真实关闭，自然exit0仅诊断结束。

## 原187取消/期限要求的必要修订

1. 连接获取之后、每个异步等待之后及提交之前都检查取消与同一剩余预算。已取消时只执行有界撤回/真正关闭，不再提交。取消发生在INSERT运行/等待中时未提交内容必须撤回，不以查询已经启动为由完成COMMIT。
2. checkout、版本/candidate读取目前先算budget再await checkout，查询使用旧budget；连接等待应纳入同一总期限，获取后重取剩余值。若借到连接时已取消/耗尽，归还或关闭自己的连接、严格拒绝新查询。关闭/撤回错误保留，不静默假成功。
3. health现在使用Date.now/deadlineAt，而187明确同一单调运行期限；使用一致单调deadline对象或等价方案，禁止系统时间回退延长预算，也不在非法剩余值回退大默认。保持源版本/job行线性化和公平SQL有界候选方案。
4. 新taskTransaction当前guard用raw client.query FOR SHARE，不能让它绕过统一boundedQuery/剩余期限，开始和结束都要按相同任务signal/预算检查。createSnapshotDeadline已有非法数值校验，但undefined会回退默认预算；taskTransaction声明timeoutMs必需，则入口确实拒绝省略，而不是把默认预算当显式任务预算。原普通transaction/旧0001/runner/13集合语义保持。
5. 真实回归包含连接或INSERT实际等待期间取消/耗尽、取消后不提交、原结果/原删除与审计保留、不发生新的后续副作用、自己的连接真实结束。根因不同于185/186已证明的版本保护，旧成功证据不得扩大为取消也通过。

仍182/184/187允许范围，原单一DeepSeek继续完整正式接入和真实双服务测试，不另开子代理，不立刻全回归，不删断言/skip/加预算。G2–G6与03真实负载报告全部原目标保持，企业决策最后。
