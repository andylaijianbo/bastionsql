# Review187：正式调度初稿的取消、总期限和读取范围

## 当前实际源（182/184实现中，不是固定交付）

root观察到正式config/index/HTTP/execution/auth/cluster及已授权Store工厂/registry已有修改。本轮不是只检查health模块，182完整范围保持。以下来自当前src/server/index.js与对应Store/registry源，可能尚待实施者完善，必须在最终交付中关闭：

1. executeRetentionPurge使用`runOnce("retention-purge", () => performRetentionPurge(actor))`丢弃整个任务上下文。performRetentionPurge按原普通Store事务删除与审计，未使用signal/runId/真实任务归属。任务记录最后fenced不能替代删除事务遵守失锁/关闭取消。
2. runHealthCheckJob先`await datasources.list()`全量读取，再JS排序/slice。registry.list直接调用PG Store.datasources.list，SQL没有LIMIT；batchSize只限制后续探针，没有限制读取内存/扫描。始终取首批也使超过batchSize的数据源长期没有机会检查。
3. deadline只在chunk开始检查；readFingerprint/get等await之后用`Math.max(1, deadline-Date.now())`启动探针，已耗尽仍产生新副作用。record有独立连接/SQL预算、没有任务signal/deadline；因此等待后可能超过总期限或在关闭后写入。外层withTimeout(probePromise)也不等同真实探针结束。达到期限后全skipped且unhealthy=0会返回成功摘要，不能把未完成轮次标成功。

## 必须满足的原要求

- retention、health及janitor真实接入任务上下文，停止/失锁/运行期耗尽时异步等待后仍取消；受保护的删除/审计必须同事务且实际fenced，不回退普通无保护路径。实际旧handler等待结束后不得迟到删除/写健康/假报成功。
- 健康候选在DB端有界取页，采用可公平轮询的游标/轮次机制，超过首批也会被检查；不要全量读取后slice。没有实际计数时summary不得编造total；可明确unknown及实际batch/hasMore。可在允许cluster模块和新追加迁移保存必要状态，仍不改旧0001或runner。
- 一轮总期限覆盖候选读取、版本读取、Store读取、真实探针与结果写入，使用单调时间和同一剩余预算；耗尽严格停止新副作用，不clamp1。真实探针及其资源结束/未知结束如实处理；任务失败/取消/部分未完成状态不能冒充完整成功。明确失败状态持久化所需收尾预算与业务预算区别。
- 185源版本/186job元数据的root部分通过证据保留，但不能据此接受实际租约/关闭。真实双服务任务检查须验证：失去自己的锁连接/取消/关闭/超时后旧工作拒绝；接替不被旧写覆盖；保留删除和对应审计一起撤回；多批次覆盖与SQL读取上限。

## 必要接口扩展授权（本MD先写，再同代理实施）

仍182/184允许cluster/index/datasource范围。若普通PG Store事务接口不能对保留删除事务实施真实job fencing，允许postgres.js增加仅内部受信任的有界任务事务能力或等价最小接口，复用现有transaction/ALS/受控purge/audit，而非重新实现另一套Store或在HTTP暴露raw SQL/原连接。该能力检查当前仍运行的任务/取消/期限并在事务内保护归属，保留原普通transaction及13集合语义。新事务能力确切范围与验证写入实施证据；memory/sqlite、crypto、identity/publication/MySQL、0001/runner、fixture/tools/公共harness/runner/package/locks/CI仍冻结。

健康元数据有界查询可由同一cluster内部池/表接口完成；不需要为分页随意更改通用13集合Store契约。datasource已有安全testConnection可增加内部取消/期限参数，默认行为与TLS/白名单/DNS固定/错误脱敏及归属不能倒退。

不要求为初稿立即跑全unit/defaultPG/UI。继续当前单一DeepSeek完整182/184/185/186/187，受影响定向真实测试固定后交付root；失败保留，不删assert/skip/放宽预算。G2仍须03性能基线，后续G3–G6全目标保持，企业决策最后。
