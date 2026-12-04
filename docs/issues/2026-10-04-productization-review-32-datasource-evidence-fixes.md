# 第三十二轮：有界查询证据补修及G0后端继续

2026-10-04，core部分报告结束后重新派发。T03已改，D01真PG5项3通过2失败，未关闭。UI已正式释放给review30代理。core继续已有review01 R05/R07、review24 A06、review26，不得等用户重复授权或因部分工作完成结束Goal。

## D02 — 两条失败的根因必须按边界修

当前executeQuery在try内抛single-statement KernelError，catch无条件重包EXECUTION_FAILED，导致多语句校验测试不符；保留应用校验异常原对象，SQL校验宜在取得连接前拒绝。不要把raw pg error保存在生产输出/日志/返回driverSQL供HTTP显示。仅隔离测试可捕获稳定SQLSTATE定位，禁止向生产加可开秘密调试分支。

尾注释/分号用例随后执行g = :value且value为"1 OR 1=1"；参数类型推断integer时正常PG应拒绝非法整数字面量，并非必须0rows。拆开用例并用g::text = :value检查合法字符串绑定得0rows，另整数类型拒绝用例如实验证；不能改生产参数类型/插值使错误输入成功。

toSingleStatement应拒绝只有一个分号但后面仍有SQL的"SELECT 1; SELECT 2"（当前只统计>1）；处理PostgreSQL嵌套block comment与E'escaped literal'、标准/dollar quoted literal、尾行注释没有newline，包裹SQL必须在尾注释与右括号间换行以防右括号被注释；不能正则删字符串/注释误改语义。CTE/排序/原LIMIT/OFFSET/聚合与参数位置有实际验证。目标仅受支持只读查询，非SELECT明确拒绝。

新增actual driver捕获只读SQLSTATE的测试：隔离随机schema/table/function，SELECT调用包含写动作的函数等可实际触发事务read-only的场景，确保确实由PG只读保护拒绝，非静态CREATE拒绝或包裹syntax error冒充。测试仅own新schema且finally删除，不碰其他代理/真实数据。返回结果可含内部driverSql用于当前测试，但HTTP/审计不得泄漏原SQL/参数。

完成当前D01/D02再R05（全metadata/linklocal/mapped拒绝、解析与实际连接同址/TTL、精确白名单、TLS证书不可关闭/未知选项拒绝、有界连接/查询/关闭与更新池失效），随后A06失败鉴权限制/日志与R07后端mock移除/settings/N-O矩阵。请每个子工作包实跑必要检查，继续同一授权范围直至这些完成；完成报告如实列真实PG与模拟网络证据。无修改无必要不反复跑全单位。

范围仍core拥有后端及仅pg-datasource-security.test.js；package/provider/cluster/Store PG及迁移归其他代理。矩阵写新docs/issues/2026-10-04-phase0-evidence.md，逐N/O及前两轮问题映射实际代码和测试，不改root review MD放宽门槛。整个G0尚未通过，不提前服务器PG集成。

主代理19:31资源盘点：node1664（父9340）19:10启动 --test tests/server/route-contract.test.js，子6456同文件仍存活。若这是本轮core测试，说明输出14通过后未自然退出，不得按有输出判进程成功。请核对自己session/父进程后停止自己的旧测试并修finally资源释放，再重跑确认exit0自然结束；不能动别人的测试/PG。其他节点24052/21824/16488为更早全套含integration测试残留，须识别所属session再清理。node7284及其PG17452为19:20新的活跃隔离环境，本轮不清理，交环境所属代理正常结束。

主代理后续独立运行当前route-contract：14/14、0跳过、exit0，约0.78s自然结束，T03当前行为验收通过。较早残留进程仍需按其归属清理，不以残留直接断言当前代码仍挂起。DeepSeek本轮核心/UI/provider三个代理返回429，待恢复；G1完成且主代理Store实跑81/81全通过。
