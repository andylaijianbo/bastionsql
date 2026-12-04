# Review185：健康结果单条INSERT SELECT仍会接受过期版本

## 实际复现（182/184实现中，不是最终源验收）

root读取新src/server/cluster/health.js（SHA256 E7626C3CC4B842CF0A57454228510B9E62856EBFB419E30C810ACECA1E7047DB），实际直接调用createDatasourceHealthStore。仅创建自有隔离PG/表/合成连接标记，没有改实现或测试源。

日志.cache/review/root-185-health-version-race.log，自然exit0，全部自己的客户端/Pool/PG真实关闭；before读取代码与结束后源码hash相同。此exit0只是诊断实验执行结束，不是功能通过。

真实调度：读取ds的旧fingerprint；持有它的健康行锁；启动真正health.record并在pg_stat_activity观察到该INSERT active/Lock；同一个隔离事务将datasources.connection_enc改为enc-new后COMMIT；INSERT随后解除健康行等待。结果recorded=true、get返回status=healthy，但savedFingerprint仍旧值，currentFingerprint已经改变：

| 项目 | 实际值 |
|---|---|
| old/saved fingerprint | 764b5fbc52f3da73921e6048cd94ffb6 |
| current fingerprint | 1869c0da531dc85bf7b26c62ae859414 |
| staleWriteAccepted | true |

当前INSERT SELECT对datasources的读取来自语句开始时的MVCC快照；之后ON CONFLICT等待健康行锁，不能使已选中的来源数据重新读取新版本。单条语句并不自动证明“写入时版本仍匹配”。目前get/list也不核对当前datasources版本，直接返回旧healthy。

## 原182/168要求的必要修订

1. 写入与数据源更新/删除/停用必须有实际线性化保护，例如一致锁顺序的事务/源行锁与再次版本判断，或另一个确实能保证当前版本的方案。不要仍仅用语句开始快照的INSERT SELECT宣称已保证。管理修改先完成时旧结果不得写成当前结果；若写入先完成后管理修改，当前健康读取也必须显示旧检查已过期。
2. get/list及最终HTTP展示需关联当前数据源存在性/版本/启用状态；历史可以保留，但旧版本healthy不能被作为新连接的当前健康。删除/停用不能继续显示当前健康。
3. 继续原182/168失锁/关闭后不写过期结果与runId fencing要求，实际最终调度接入时验证；仅比已经写过的health.run_id大小，不等于当前job lease仍有效。确保异步等待之后仍按实际任务归属拒绝旧写入，不用状态标签假造锁存在。
4. 受影响真实PG回归必须包括写入实际等待期间的配置变化，以及配置变化后的当前健康读取。测试可通过自己的锁和观察真实等待确定顺序；修复后可合法把更新串行化到写入之后，不要求使用会制造反向锁序死锁的同一个测试事务。判断依据为实际提交顺序与最终当前版本，不以固定sleep或mock作证。

范围仍182/184允许cluster/对应针对性测试及文档，其他冻结；无新子代理、不暂停其它已授权实施。root先MD，再交原单一DeepSeek；不要对未完成初稿做全unit/defaultPG/UI重复。固定最终代码后交实际证据与hash，root独立验证。

G2未通过，完整G0–G6目标及企业/业务/实际部署决策最后保持。

## 当前源版本保护的root独立复验（部分证据）

root加载4E730186C8A5C49EE9089B20A78418F90DEA469649FFC65BA581B2093CFBDF79的health.js直接调用真实方法，先在自己的事务更新DS但未提交，让真实record等待源行FOR SHARE（pg_stat_activity active/Lock已观察）；更新提交后旧fingerprint写入recorded=false/reason=changed。随后当前fingerprint正向写入/get healthy成功；实际停用后get显示disabled且stale=true；实际删除后get显示deleted且stale=true，list不返回当前healthy。结束后源码hash相同。

日志.cache/review/root-185-health-source-fixed.log，自然exit0，所有自己的Client/Pool/PG结束。只证明源版本与当前视图这部分；不是实际testConnection/完整健康任务/真实job lease或G2验收，186任务归属竞争和182正式接入继续。
