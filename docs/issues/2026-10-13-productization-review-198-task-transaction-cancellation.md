# Review198：任务事务超时后实际查询仍等待

日期2026-10-13。G2 182/187任务取消与实际关闭门槛，DeepSeek执行，root复审。197已接受健康读取部分；此包是另一项真实缺陷，不撤回正确的健康修复。待194完整交付和interrupt后单一代理执行。

## Root实际证据

.cache/review/root-197-task-fence-timeout-diagnostic.log：自有embedded PG、随机隔离schema、正式Store current schema5。job retention-purge current_run_id=1/last_status=running，自己的Client持该行FOR UPDATE；taskTransaction timeout400ms的真正FOR SHARE fence查询被观察到active/Lock。403.9342ms调用返回预算错误，handler未进入；650ms观察时该确切自有PID仍active/Lock，锁尚未解除。Store源码7CB37A32AF8DA1EF615ED7DFFF164669F42AA855B8AF720722F555741535FF41前后相同。最后自己的锁/Client/Store/Pool/schema/PG全部结束，OWN_CLUSTER_STOPPED、自然诊断exit0；exit0是诊断完成，不是任务查询实际结束通过。

当前taskTransaction明确有客户端总预算及不提交保护，但它走普通withSerializedTransaction/boundedQuery，PG仍继承普通30秒statement_timeout，release(true)不能立即停止blocked SQL。不得把本地pool0/调用错误当后台停止。

## 完成标准

正式保留清理与运行约束的任务事务：ready/checkout/BEGIN/序列化锁/fence/每笔body SQL/COMMIT，共享实际单调总预算和取消约束；过期/取消不发新工作、不提交，实际正在等待的自有SQL也在明确有界范围停止，不等测试释放锁或普通30秒到期才结束。不能导致后续普通Store预算变短。任务失去归属时仍不提交、接替线性化规则和原13业务集合不变。

## 授权范围

Store最小内部任务执行路径、必要新内部helper、server保留清理调用若需要传递可信取消能力、cluster必要窄支持、真实相关测试和证据MD。普通transaction/q/快照/普通Store方法在没有任务选项时保持原行为；不给HTTP输入或一般业务提供任意cancel PID或rawclient能力。健康getWithin已接受，除必要共用辅助不要改其语义。不改迁移、memory/sqlite、identity/publication/MySQL、包/lock/CI/harness/fixture/tools。

- 可用限于任务的server剩余statement预算和/或真实取消能力，必须使用自己确切client/query/PG连接，不杀未知后台。不要拿私有测试helper当生产依赖，不假设未验证PG driver取消API支持TLS。实际TLS/连接配置继承现有可信Store，不保存或回显秘密。
- 若body拿到context.client，其query也须是受预算/取消约束的能力，不能让body绕过保护且直到普通30秒才返回；生产Store purge路径和commit/guard保护都要覆盖。
- 成功路径恢复普通预算或事务局部设置自动恢复；取消/超时失败保留真实资源归属与可观测未确认结束，不假关。关闭job/server时按原顺序，取消不会把其他实例任务当自己杀掉。

## 必须真实验证

1. 精确Store pool等待，任务短期限失败不进入body，真实late借连接释放。
2. 自己的真实序列化锁等待及fence行锁等待；SQL active/Lock后短总预算失败，handler不进入，保持测试锁时该自有SQL/backend确切结束；短有界观察可允许<=1000ms，不改为30秒或释放锁才成功。
3. body真实SQL锁等待：短总预算失败，不提交业务变更，真实后台结束；只用Promise.race不足。
4. SQL已经active等待时实际abort；明确配置/验证取消收尾预算，不能把前置abort冒充中途通过。失去job归属/关闭发出取消后旧body没有提交。
5. 成功任务后同一普通Store backend/读取预算正向不被污染；现有health20/readiness5、taskTransaction fencing和原job/Store相关测试均保持。

写 docs/issues/2026-10-13-review-198-task-transaction-cancellation-evidence.md，准确记录当前诊断和每次失败/最终运行的原始日志、hash/数量/自然退出/自有收尾。主代理独立验证后才能接受该包，191真实性能仍必需。不要重复全unit/全默认PG/UI（root在G2最后稳定源执行），不提交/push/部署、不删除历史未知资源。
