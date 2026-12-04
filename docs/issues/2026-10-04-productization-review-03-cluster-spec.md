# 产品化第三轮要求：集群能力

**状态**：预备规格，G1 主代理验收前不集成。  
**执行者**：DeepSeek V4.1 Flash；**复审者**：主代理。参照 Goal G2 与 Phase 2。

## 1. 决策

ADR-0027 选择 PostgreSQL 作为默认共享协调系统，不新增 Redis 必选依赖。正式集群全部连接相同 Store/schema；memory/sqlite 标注单实例，无任何分布式宣称。使用 DB 时间减少服务器时钟差影响；正确性优先，资源预算可配置，不编造企业容量。

## 2. 接口与集成

- `src/server/cluster/rate-limit.js`：`consume({key,limit,windowMs}) -> {allowed,retryAfterMs,remaining}` async；执行层 await，键按binding+environment，不按进程。真实滑动窗口或严格文档化算法，parallel调用不超额，DB故障拒绝执行（不回退无限额度），窗口状态有有界清理。参数为有限正整数；凭据本身不进入key/log。429含正确retry信息。
- `src/server/cluster/jobs.js`：每个job名专用session advisory lock（持有连接，不能查询完就release）；运行后可靠unlock/释放。`runOnce(name,handler)`返回winner/skipped/result；job运行历史/下一次/失败状态保存PG。关闭时停止调度、等待/取消运行，连接失败不能继续宣称持锁；handler必须按幂等/事务设计，避免故障切换重复删除、通知与同步。
- Store增加版本迁移创建限流/任务状态必要表，不在第一次API请求时随意DDL。限制pool和job连接预算，防止job占满导致发布/执行永久等待。
- 保留清理接入协调器，未来IdP同步/健康检查同一接口；双实例唯一运行，不能通过本地内存选主。
- active release/binding/account 不缓存即可保持即时读取；若缓存必须有最大陈旧时间及失效机制。当前阶段可避免缓存以减少复杂性，不做无测试的LISTEN/NOTIFY装饰。
- `/manage/system/jobs` 只有platform-admin及明确只读auditor能查看，不能公开泄露错误路径/凭据。settings报告实际cluster mode/limiter/jobs及预算，SQLite显示单实例。
- shutdown：停止接收、等待inflight有timeout、终止剩余请求与连接、释放SSE/计时器/锁/pool；SIGINT/SIGTERM CLI调用，重复close安全。请求进入/退出计数不遗漏拒绝路径。

## 3. 真实双实例验证

1. 同PG两server同binding合计limit，不是每实例各limit；并行发请求限制精确，无skip。
2. 停止A，B仍调用；重新启动A不清空额度；PG不可用不无限放行。
3. 两协调器竞争同job，handler仅一次；持有期间另一实例跳过，完成或断连接后可接手；失败状态持久化。
4. 发布/回滚/吊销binding在B下次读取即生效；旧token降权停用仍有效验收。
5. shutdown运行中的查询被有界处理，HTTP/pool/job timers无残留；池大小配置可实际观察。

## 4. 性能脚本与证据

新增 `scripts/perf/cluster-load.js` 或同类Node脚本，可选择并发/时长/实例数，隔离mock和真实PG数据源结果。写 `docs/perf/2026-10-04-local-baseline.md`（实际运行日期可更新）：硬件/Node/PG版本、样本量、并发、p50/p95、错误率、成功/限流占比与每实例连接数，原始JSON留可复算。脚本失败必须非零退出，不能把预期429计为服务故障，也不能把意外错误忽略。本机基线不等于企业容量验收，最低QPS/SLA保留Goal最后决策项。

主代理运行真实PG集成和负载脚本，复审异步锁的生命周期、fail-closed与资源关闭，才标记G2本地能力通过。

## 5. 参考

- PostgreSQL 官方锁说明：https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS
- node-postgres 事务必须同一client：https://node-postgres.com/features/transactions
