# Review128：G2共享协调接入真实服务（书面排队）

## 前置与完成标准

补充原review03。仅G1的02/09/106/107/126全部root验收后派发，不以独立cluster模块绿替代阶段门槛。ADR0027既定PG共享协调，不新增Redis必选项。正式PG服务默认共享限流和任务，SQLite/memory如实单实例；缺配置或PG失败不得回退无限额度。

完成标准：两个真实HTTP服务合计消费限额、认证失败限额、保留任务协调均跨实例生效，重启不重置；停A后B正常；发布/回滚/绑定吊销次次真实读取；关闭有界、自己的HTTP/执行/锁/pool结束，无隐藏收尾失败；设置和任务页面显示真实强制状态。企业容量与正式SLA继续最后决策。

## 范围与实施顺序

允许src/server/config.js、index.js、execution/index.js、http/index.js、auth-failure-limiter.js、datasource/index.js必要连接预算/关闭接入、cluster模块必要适配；新增真实双HTTP集成与针对性测试、ADR0027/启动说明/本包证据。冻结Store/crypto/publication/identity/MySQL实现、前述迁移工具、package/lock/CI。确需扩冻结范围先列实际问题，root写新MD后修改。

1. 复用现有createPgRateLimiter/createPgJobCoordinator/applyClusterMigrations，构造时严格配置，有效schema来自同一正式Store配置；listen前完成cluster版本迁移与就绪验证。迁移只初始化阶段，不在请求中DDL。SQLite/memory不创建PG资源。注入依赖所有权明确，构造/初始化/listen任意失败都收尾自有资源，失败可重试真实关闭。
2. execution真实await共享限流，key按binding+environment，原dapi授权/范围/字段和审计保持；429有正确Retry-After。跨实例并发不超共享滑动窗口，PG故障明确拒绝业务SQL。限流key不含明文凭据，废旧窗口有界清理。
3. HTTP认证失败计数也共享，保留可信来源与拒绝审计首次/重复语义；输入轮换不能创造无限bucket或重置计数。资源上限与共享overflow策略明确，PG失败不能回退本进程导致绕过；SQLite旧单进程有界策略保留。后续企业登录可复用接口，当前不提前做G3接入。
4. retention通过jobs.runOnce持有真实session advisory lock，删除事务尊重失锁/关闭/运行id fencing；不把持锁查询后release当选主。实际调度、取消与失败状态持久化，实例重启看到真实历史。未来IdP/健康检查仅接口预留，未执行不得显示已成功。/manage/system/jobs权限限制且错误脱敏；auditor未正式接入前不可编造角色能力。
5. 协调pool与Store/业务pool各有严格上限、连接/语句/关闭预算；jobs至少留一个连接给其他协调请求，配置不能死锁或悄悄放大总连接。不能把可配置总预算写成已满足企业容量。datasource传递已有真实PG预算，不改已接受MySQL安全行为。
6. shutdown停止接收新请求与调度，等待/取消在途请求、关闭SSE/定时器/协调锁与自有pool；重复close与失败重试保持106语义，关闭失败真实非零，不以kill调用或统计清零充当实际完成。 injected资源不关闭，其他信号handler不删除。
7. active release/binding/account保持每次Store读取，无缓存宣称。settings显示PG共享协调真实模式/预算/状态，SQLite单实例；不返回URL/秘密。

## 验证与证据

真实同PG双HTTP：同binding+environment并发合计限额；两个环境/不同binding不串额度；重启A不重置；PG断开不执行业务SQL；认证失败跨A/B共享且轮换标识有界。两个服务竞争保留任务仅一个执行，失败/失锁后接替与历史可信；停A后B继续调用。发布/回滚/绑定吊销在B立即生效，已有降权/停用授权不倒退。

关闭中真实长查询/HTTP/SSE/锁会话有界收尾，启动失败无自有资源遗留；配置非法在构造前拒绝、设置值与实际行为一致。定向真实整包一次后冻结交root，root独立复跑，再现有unit/默认PG/UI回归。实现新增断言真实行为，既有assert不可删/skip/扩大预算来造绿。

review03性能脚本和docs/perf真实基线在此包稳定后另写独立书面包，同样使用实际双HTTP真实PG；无论此包单独绿，缺性能基线不标G2完成。

## 状态

未派发，G1仍待迁移/恢复及完整阶段验收。全部G0–G6原Goal保持。
