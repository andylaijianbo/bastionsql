# Review135：G1多进程首次管理员与跨实例保护验收

## 缺少的验收与完成标准

原review09明确CLI bootstrap多进程唯一首admin，以及最后管理员跨实例竞争统一在事务边界。当前真实启动包只有先后两次bootstrap，PG cluster已有发布409/审计回滚但没有真实首次管理员并发与最后管理员竞争验证。生产identity.withTransaction/PG全局写锁已存在，不新增身份功能或提前集成G3。

完成标准：同一空PG/schema上两个不同真实CLI同时bootstrap只一个成功，数据库只有一个初始admin/对应token/成功bootstrap审计，输家不打印token、没有部分记录，两个真实child都自然close；两个真实服务/Store实例同时降权或停用最后两位admin，只一个成功且最终仍至少一位active platform-admin，失败分支无审计/部分修改。保留真实授权与事务要求。

## 范围与实施要求

新增tests/integration/pg-identity-races.test.js，必要测试专用helpers/identity-race-preload.js与135证据MD。所有生产源码、既有129 jobs/126只读/106启动测试、共用PGhelpers/harness/runner/package/lock冻结。新文件默认PG自动枚举，不能改runner或旧测试跳过；不能用memory/模拟PG证明。

- CLI并发用两个实际Node进程与同一正式config/环境key，bootstrap admin id不同。需要同步时仅测试侧preload在真实bootstrap入口前建立有界ready/start屏障，原方法最终实际执行；生产无DATAAPI_TEST开关，不替换数据库结果。父进程从spawn即观察真实close/error、输出只在测试内捕获，日志不打印rawToken/连接秘密。
- fixture是本次随机schema和自己的临时文件；只清理自己资源，失败finally释放barrier、关闭/终止自己的child并等真实close、关闭服务/Store后drop schema，收尾失败可见。屏障与操作都有独立明确预算，不能留下gate无限等待。
- 最后管理员竞争可以真实双HTTP或两个独立PG-backed service分别操作，通过实际账户/审计读取核验赢家与输家；同时调用已存在服务方法，不mock transaction。身份创建与授权符合现有角色/团队规则，不扩大来源权限。
- 检查两种保护路径：两位admin并发去掉platform-admin角色，以及并发停用，互相隔离fixture。确切错误按既有公开契约，不能把任意失败或两次失败算保护通过。
- 定向真实新包一次后冻结交root，不跑全unit/默认PG/UI重复；root最后默认入口包含新文件。129正在固定旧枚举上跑全量，双方无共享文件，不把其本次未含新文件的结果写成已验证135。
- 实际生产缺陷先报告具体复现，由root先写MD扩范围，不自行改identity/Store。

## 状态

书面交独立DeepSeek V4.1 Flash做验收测试，最多两位实施者。107仍待106最终完整回归；G1不提前通过。
