# 第十六轮：共享额度与任务锁边界

2026-10-04，G2独立模块实现过程中源码复审，以下尚无主代理完整测试通过结论。对应 review-03/12 A，仍不接入服务器。

## K01 [P1] 失败详情含原始驱动错误

rate-limit.js connect/consume/prune catch 与 jobs.js 启动等catch 把 error.message 放 details.reason。该字段进入 KernelError.toJSON，会把URL/password/内部SQL拓扑传给调用者。仅统一对URL做替换仍不足（password=...等原文）；对外只稳定分类及request标识，安全诊断状态也不保存原始任意message。任务handler错误同样可能含token/密码/code，不能只脱敏postgres URL。测试注入带秘密的errors，任何result、details、持久化任务状态不含秘密。

## K02 [P1] 闲置清理不能清空尚有效的长窗口

rate-limit.pruneIdle(windowMs)只比较updated_at，没有记录key自己的window。短window的清理可以删除长window仍有效的额度，例如24h窗口已消费1次、2h后用1min清理将其删除。按每row真实到期时间清理，或保守按允许最大窗口；更新window规则记录清楚，不能用一个任意短参数重置全部配额。补长/短window同时存在的真实PG测试。

检查时间应在获得row锁后读取DB时钟；不能让等待锁的调用使用等待前的过期时间并提前释放额度。建议锁成功后单独SELECT DBclock；测试用受控阻塞跨window验证，不能仅正常快速并行测试。

## K03 [P1] 锁释放先于任务状态提交，旧任务可能覆盖新任务状态

jobs.executeRun当前handler结束后先unlockSession，再UPDATE runs/jobs，另一实例可获取锁并startJob，旧实例的finishJob随后覆盖新实例running状态。持锁完成最终状态更新再unlock，或对job.currentRunId做条件更新并在锁失效时不可覆盖新run。startjob与startrun、finishjob与finishrun需同成同败，不遗留无history的running/部分完成状态。

持锁client出现error/end时立即取消AbortSignal并标记锁失效，监听器须移除；正常Pool idle error也不能成为未处理异常。handler接口含signal及当前run/fencing标识，集成者明确遵守取消/幂等与effects fencing，不能声称网络故障后仍绝不并行（已运行的外部请求不可能被绝对撤销）。至少新状态与后续受控写入不能被旧run覆盖；测试终止本case的锁backend，旧handler收到取消，新实例接管，旧run不能记success/覆盖新run状态。所有disconnect目标限定本测试创建连接。

## K04 [P1] 有界资源与关闭

池connect/SQL等待必须有可配置正整数超时，不只是close timeout。close取消inflight，不能只release持锁client还让handler持续无signal；两次并发close共同完成、不放弃连接。预算要在并发入队之前reserve，避免同一eventloop多个runOnce都通过maxConcurrent检查而耗尽池。跨schema lock keys须包括schema，避免不同安装的同名job相互跳过。真实PG测试覆盖上述边界。

DeepSeek G2代理仅修改其cluster目录/独立测试/ADR0027。先失败测试后修；主代理后续独立运行，不计整体G2完成。
