# Review182/184/185/186/187/188 实施证据：G2 正式服务接入共享协调

本文件记录 G2 正式接入（182 完成标准 + 184 协调池/统一迁移 + 185 源版本线性化 + 186 任务归属线性化 + 187 取消/总期限/有界读取 + 188 写入等待中取消）的实际改动、测试结果与资源收尾。未提交、未 push、未部署。

## 1. 实际改动（文件与 SHA256）

| 文件 | SHA256 |
|---|---|
| `src/server/config.js` | `7BE428B58BCD7F3F1062216AE7019CB0A59B5252B6A22B5AF61C8AE76C706634` |
| `src/server/index.js` | `0586A51231DEB7595829E132E51E338A7CCAC4FF9CC735D96CCE6871D0DBB7DD` |
| `src/server/execution/index.js` | `D0D555E19A656352B74F76CC2DA8C07E0D8A9B4DB985C7515B2864788C8659C9` |
| `src/server/http/index.js` | `579F98561694F40F18404B2E3392408F4633DCB5FE09A70A7FE960CEAC3285CB` |
| `src/server/auth-failure-limiter.js` | `2AC0D1FA56027EE27CAF19573EB9D785D77130AFC335B784767989B934360B63` |
| `src/server/datasource/index.js` | `651B8CAD07A61C4290FC72F2BCF0AFCF9E7C4E56094D53AD4B9B1C7498FFF2A7` |
| `src/server/cluster/migrations.js` | `7463449BFF645F9CEF9851D08D5E9DDB56984C8D2FB9D4A60E4470ABA936D851` |
| `src/server/cluster/index.js` | `83D93C9F5DB90D6AB6FCF0F7EEA4A566065DD8BDB78C4259E6803A03A8E02E95` |
| `src/server/cluster/health.js` | `83399B7E2D57B9DB1B6504A09DD39D9DA5CD20D65CA774271FC5A23A0DB72DBC` |
| `src/server/cluster/jobs.js` | `F9CFAADBEC66BF819862A63585198513EDDC24B4D3558D6BD232A5952F0383AE` |
| `src/server/store/postgres.js` | `3D5BE720E557FA651FAC4FCA1D57145FDE97602E153B2D354F1E175BF972BFE3` |
| `src/server/store/migrations/index.js` | `EF510B7037AFDA6917632C4B4231B22F1FCC7985FE594CCB42067480F3E2DFD3` |
| `tests/integration/pg-g2-serving.test.js` | `566847736C4D6A01742486B5D7F41C30016F56785B6A71EF4E6DCE58EBA5E5DA` |
| `tests/integration/pg-store.test.js` | `DBCCFC3C392CC13D1A7C39375F8BBB56237991ECC63B94D6A380C371677108FE` |
| `tests/integration/pg-store-migrations.test.js` | `9F8E96AE137F104732EBB99D4EC7073881E64667AA4344CD1664EEE1821C926F` |
| `tests/integration/pg-server-startup.test.js` | `FD35A42E0E3DFC1C1ADF9101B91AD0622C7BAC3A69016855CC3BA26B85BED40F` |

文档：`docs/adr/0027-postgresql-shared-coordination.md`（统一版本 registry、协调池能力、认证失败共享计数、任务事务 fencing、健康版本保护）、`docs/server-startup.md`（中文 `cluster` 配置与任务行为）。

### 1.1 共享限流与认证失败

- 正式 PostgreSQL 服务在 `createStudioServer` 内从 Store 取得**自有协调池**（`store.createCoordinationPool`，与业务池分开预算；关闭后拒绝再建），构造 `createPgRateLimiter`／`createSharedAuthFailureLimiter`／`createPgJobCoordinator`／`createDatasourceHealthStore`。构造中途失败会释放已建池，并把可等待的 `coordinationClose` 观测挂到失败上。
- `execution.execute` 真正 `await` 共享限流，key = `binding:<id>|env:<environment>`，429 带 `retryAfterMs/retryAfterSeconds`，HTTP 层补 `Retry-After`；协调对象缺失或 PG 不可用一律拒绝业务 SQL（实测 503 且 `executeQuery` 调用数 0）。
- 认证失败计数改为共享 PG：可信来源经哈希落入至多 `authFailureMaxBuckets` 个固定 bucket，来源标识不入库；保留首次拒绝审计语义；PG 无法判断时拒绝，不复用本进程额度。
- SQLite/内存不创建任何 PG 资源，保留原有有界单实例策略，settings 如实报告单实例。

### 1.2 保留清理、健康任务、调度与状态

- 保留清理、数据源健康、清理任务都经 `createPgJobCoordinator.runOnce` 执行，session advisory lock 决定唯一执行者；`/manage/system/jobs`（仅 platform-admin）显示持久化状态/历史，`identity-sync` 如实显示未配置。
- 保留清理的删除与审计在同一条**受运行约束的事务**内（`store.taskTransaction`）：事务内锁定 job 行并核对 `current_run_id` 与 `last_status='running'`，接替/取消/超预算整笔回滚。
- 健康任务用 `createHealthRoundDeadline`（单调时钟）统一覆盖候选读取、版本读取、探针与写入；候选由 SQL `LIMIT` 有界公平取页（最久未检查优先，`hasMore` 由真实多取一行得出，不编造总数）；期限耗尽或取消一律记为失败轮次，不冒绿。
- 健康写入先锁源行 `FOR SHARE` 再核对指纹，再锁 job 行；读取时 JOIN 当前 datasource 行，返回 `stale/disabled/deleted`，不把旧版本 healthy 当当前健康。
- `taskTransaction` 明确要求 `timeoutMs`，缺少即拒绝；fence 查询走统一 `boundedQuery`（同一剩余预算）。

### 1.3 关闭与注入归属

- 关闭顺序：停止接收新请求（先 `closeIdleConnections`，有界宽限后 `closeAllConnections`）→ 停调度 → 关协调任务与协调池 → 关业务数据源池与自有 Store；只有自有资源真实结束才计成功，未确认的协调池保留在归属集合并以 `unconfirmed` 计数，不假 0。
- 注入的 Store 不被关闭；本次自建的协调池始终由服务自己关闭。

## 2. 实际验证结果（固定源码，自然退出）

命令：`node scripts/run-pg-tests.js tests/integration/pg-g2-serving.test.js tests/integration/pg-server-startup.test.js tests/integration/pg-store.test.js tests/integration/pg-store-migrations.test.js tests/integration/pg-store-cluster.test.js tests/integration/pg-cluster-jobs.test.js tests/integration/pg-cluster-rate-limit.test.js`

```
# tests 82
# pass 82
# fail 0
[pg-test] embedded PostgreSQL stopped and temporary data removed
```

`tests/integration/pg-g2-serving.test.js`（18 项，真实双 HTTP + 同一真实 PostgreSQL）覆盖：同 binding 跨实例合计额度、不同 binding 与环境独立、新实例不重置、429 带 `Retry-After`；协调表缺失时拒绝调用且业务 SQL 未执行；认证失败跨实例共享且 bucket 有界；任务持锁唯一执行、journal 权限与持久状态；失去持锁连接后接替；发布/回滚/吊销绑定在另一实例立即生效；源版本线性化（`changed`/`stale`/`disabled`/`deleted`/`fenced`）；真实健康任务健康/不可用/部分失败与探针期间修改不覆盖；`taskTransaction` 仅当前运行可提交、接替/结束/取消/超预算回滚；有界公平取页（batch=2 时 4 轮内 5 个数据源全部检查）；预算耗尽轮次记为失败；协调池 close 真实 pending 与受控 end 失败不假 0；**188** 写入等待健康行锁期间真实取消未提交；已耗尽轮次借连接前即拒绝；`taskTransaction` 缺 `timeoutMs` 拒绝、fence 等待期间取消不提交；协调池独立预算/关闭后拒绝；关闭时有界取消真实长查询并停止接受新连接；`cluster` 配置非法值在创建资源前拒绝。

单元回归：`npm run test:unit` → `# tests 756 / # pass 756 / # fail 0 / # cancelled 0 / # skipped 0`（与 G1 独立验收的 unit756 数量一致）。

迁移/启动受影响断言只按“追加版本”精确更新：`pg-store-migrations` 全量 `applied` 等于全部 registry 版本，并新增真实 v1→v5 升级用例；`pg-store` 主键数 14→19 且表集合含 4 张 cluster 表；`pg-server-startup` 版本断言改用 `CODE_SCHEMA_VERSION`、settings 显示真实 `postgres-shared`。旧 `0001_initial`、runner、fixture/tools/公共 harness/MySQL/identity/publication 未改动。

## 3. 未完成与保留

- 03 真实负载脚本与 `docs/perf` 基线仍由 root 另包派发；缺该报告不得宣布整个 G2 完成。
- 只读 auditor 角色属 G3，当前未接入，接口只允许真实 platform-admin。
- 企业容量、正式 SLA、真实部署凭据与试点仍留最后决策。
