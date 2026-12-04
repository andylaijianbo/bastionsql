# Review186：当前任务版本条件仍受等待期间MVCC快照影响

## 实际证据

上一Goal turn完成G1整体独立验收并复现185，属于实际进展。本turn重新确认182子代理running，读取当前health.js（96B4C688508A43D365DCCDC74794DE1B34D9BFDC94FF24522A0DB99775758C00）已加入源行FOR SHARE与当前get/list版本视图；不把实现中变化当已完成。

root又直接调用当前createDatasourceHealthStore进行自己的隔离PG实验，不改源码/测试：fenceJob=health、runId=1，实际INSERT在健康行锁上active/Lock；另一个自己的连接将cluster_jobs.current_run_id改成2且真正提交；释放健康行锁后旧record仍recorded=true、savedRunId=1、status=healthy。真实提交顺序为takeover-committed→old-record-settled，updateBlockedByFence=false。before加载与结束hash相同，日志.cache/review/root-186-health-job-fence-race.log自然exit0、所有自己的连接/Pool/PG结束。exit0仅诊断完成，不是功能通过。

源版本行锁解决的是datasources更新序列；recordSql里EXISTS(cluster_jobs.current_run_id=$5)仍是开始时的快照。等待ON CONFLICT期间当前job run已经改变，语句不会因此重新选择。仅比较health.run_id大小也不足，因为新run还没写这条健康行。

## 同原182/184/185范围的必要修订

1. 当前任务归属检查与健康写入需有实际线性化保护。可采用一致顺序的当前job行锁及真实运行状态判断、受真实锁会话约束的写入等合适方案；不要只增加另一个快照EXISTS就称已fenced。当前run已切换并提交后，旧run不得写。
2. 已完成/失败/关闭的run即使current_run_id还保持旧值，也不能作为仍运行的任务；最终调度接入要结合实际租约/取消信号，异步等待后仍检查，预算/关闭后未结束的旧handler不能迟到写入。仅job行保护的证据不等同真实session advisory锁仍持有。
3. 真实回归包括health写入实际等待时新的run先提交（旧写应拒绝）或当前run保护让新run串行到旧写提交之后（明确提交顺序）；以及run已结束/已失效的旧写拒绝。实际失锁/关闭与接替由182正式双服务任务包验证，不把本次简化job行诊断当那一门槛通过。
4. 保留185源版本更新/删除/停用及当前读取过期识别；等待/关闭/回滚有界，所有真正收尾失败保留；锁顺序避免逆序死锁。实验中的合成数据只是查询边界证明，不代替真实testConnection。

仍原单一DeepSeek182继续其它已授权集成，不新增子代理、不暂停全包，不改冻结领域和0001/runner/fixture/工具。root先写本MD，再交同代理。稳定源后按182一次受影响真实包及证据交付，G2仍需03实测性能基线。G0–G6全部目标保持，企业决策最后。

## 当前job元数据边界的root独立复验（部分证据）

root直接运行4E730186C8A5C49EE9089B20A78418F90DEA469649FFC65BA581B2093CFBDF79的health.js：旧record实际在健康行active/Lock时，另一个自有连接的current_run_id更新也被真实job行锁阻塞（pg_stat_activity已观察），更新不能先提交。释放健康行后旧record先完成，接替更新随后提交；再尝试旧run被拒绝。current_run_id匹配但last_status=succeeded/failed的两个run也拒绝，新的running run正向写入成功。

日志.cache/review/root-186-health-job-fence-fixed.log，自然exit0、源码前后hash相同、全部自己的Client/Pool/PG结束。这个证据只接受job元数据线性化与结束状态判断，不接受真实advisory lease失去/关闭/预算后的运行体行为；后者仍须182正式任务接入及真实双服务测试。等待已保护时，网络回调先后不能替代DB提交顺序；真实更新被job行锁阻塞才是这里的证据。
