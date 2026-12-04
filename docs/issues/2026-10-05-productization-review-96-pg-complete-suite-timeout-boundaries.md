# Review 96：82/91 交付后的完整 PG 仍有两项失败

root 独立默认 `node scripts/run-pg-tests.js --embedded`：真实 PG16.14，173 项、171 通过、2 失败、0 跳过/取消，168.53 秒自然退出，停库并清理本次目录。日志 `.cache/review/default-pg-review91.log`。memory/SQLite 最新39/39，自然19.23秒。实施者173/173是其实际单次结果，不替代本次失败，也不以再跑到绿色作为修复。

## 本次失败

1. `pg-store-network.test.js:185` stalled proxy 测试，在尚未 `proxy.block()` 的 `store.ready` 阶段因 migration 单句200ms期限失败，未进入目标故障。应区分正常准备预算与实际注入故障，不把负向测试在准备阶段失败算作验证成功。
2. snapshot deadline 的 import 等锁测试：得到的错误没有 `timedOut=true`，原断言保留，目标为空/有界收尾同样保留。此前晚到未处理 COMMIT 已修，本次属于不同错误边界。

## 确认源码缺口

PG `checkout(snapshotDeadline, phase)` 已按剩余期限计算 connectBudget，但它的定时器始终构造 `SQLAPI_DATASOURCE_UNAVAILABLE`，不使用 `snapshotDeadline.expiredError`。当整项快照预算在 checkout 耗尽而非 advisory lock 耗尽时，确实存在稳定契约不一致。需要记录实际失败 phase/稳定code，不能只把测试放宽为“任何拒绝都算超时”。

## 原 G1 DeepSeek V4.1 Flash 下一轮范围

- 保持82/91生产Store与snapshot所有权，允许本轮处理原已归G1的 `tests/integration/pg-store-network.test.js`。不改 config/CLI/HTTP/迁移/package、共享 cluster 源或他方模块。
- 总快照期限在 ready/checkout/BEGIN/lock/read/insert/提交前的耗尽使用同一稳定超时契约。自身连接预算更短时仍准确区分连接失败与总预算耗尽；真实连接/auth/业务错误不能全部改成超时。
- 给实际 checkout 超预算加负向验证，确认未申请已过期工作、迟到连接释放/销毁、目标空、未处理拒绝为0；保留原锁负向，不只测error helper或改assertion。
- stalled proxy 测试必须实际到达 block 后测试 query/probe/transaction。为正常准备保留合理预算，目标 I/O 仍实际有界；不扩大生产默认、不删故障、不以网络/迁移失败提前结束为通过。明确选择如何保证目标阶段进入，不靠重试至绿。
- 实施者先前完整默认运行还曾出现cluster `idp-sync` 开始失败，应保留原日志与事实，不声称从未失败；若再次出现，给root真实错误/code/phase，另按所有权派发。不能越权修改cluster。
- 先专用snapshot+network负向与memory/SQLite39，再一次完整默认PG；完成交付root独立复审。不要无理由反复整套直到偶然绿。正式09仍待G0。

该包书面排队；当前实施并发为G3的88/92与G4的83/86/89/95，slot空出后恢复原G1模型，不额外并行第三请求。

## root 交付后独立验收

专用 snapshot/network：30/30，0失败/跳过/取消，自然30.29秒并清理。一次完整默认入口：178/178，0失败/跳过/取消，自然145.25秒，嵌入PG停止且本次目录删除；日志 `.cache/review/root-default-pg-after96.log`。96具体修复接受，生产默认预算未扩大。

实施者此前178/177/1生命周期probe超时仍保留；root本次绿色不抹去该故障，103另由PGharness所有者定位实际回收及有界退出。正式09仍待G0其余门槛。
