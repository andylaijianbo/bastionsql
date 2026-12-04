# Review 82/91 证据：实例密钥、严格密文、全路径总期限

**日期**：2026-10-05　**范围**：仅 `src/server/store/{snapshot.js,index.js,sqlite.js,postgres.js}`、`tests/store-snapshot/**`、`tests/integration/pg-store-snapshot.test.js`。未接 config/server factory/CLI/HTTP/crypto.js/migrations/package/备份工具/他方模块，未切换正式默认存储，未启动 review09。**不声称 G1 完成。**

## 命令与结果（真实 PostgreSQL 16.14）

| 命令 | 结果 | 自然退出/清理 |
|---|---|---|
| `node --test tests/store-snapshot/memory.test.js tests/store-snapshot/sqlite.test.js` | **39/39 pass, 0 fail, 0 skip** | 无外部进程 |
| `npm run test:postgres -- tests/integration/pg-store-snapshot.test.js` | **25/25 pass, 0 fail, 0 skip**（3 suites） | 16.14 启动→自然停库→临时数据删除 |
| `npm run test:postgres`（完整默认选集） | **173/173 pass, 0 fail, 0 skip**（6 suites） | 16.14 启动→自然停库→临时数据删除，日志 `.cache/review/deepseek-g1-default-pg-after-91.log` |

review-91 失败定位：shared deadline-contract 的 blocker 由 `async function` 返回 Promise，`startBlocker` 只 `await blocker.ready`（Promise 上的 `ready` 为 `undefined`，立即通过），因此 A-E 锁尚未持有就开始计时，且 blocker 未在 finally 观察 → 出现 “Missing expected rejection”、以及 store 已关闭时晚到 COMMIT 的 `PostgreSQL store is closed` 未处理拒绝。修复见下节。修复前同会话另一次完整默认 PG 运行出现 2 项失败（日志捕获到 `Cluster job coordinator could not start job 'idp-sync'`，属 cluster 模块，非 store/snapshot 文件）。

## 实际入口接线（逐条）

1. **实例 key 权威（三 backend）**
   - memory `createMemoryStore`、SQLite `createSqliteStore` 用各自实例的 `secretBox`；PG `createPostgresStore` 用 `config.crypto || config.cryptoProvider || defaultCrypto`（`secretCrypto`）。
   - import 不再接受 `options.crypto`：`assertNoCryptoOverride` 明确拒绝 “does not accept a crypto override; the store instance key is authoritative”。伪 provider 无法让 wrong-key 快照入库。
   - 同 key 自动成功；不同 key 默认拒绝且目标 0 对象；`reencrypt:true` + 显式 `sourceCrypto` 时，输出必用**实例目标 key** `encryptSecret`，并**再以目标 key 解密校验**后才允许插入（`reencryptConnections`）。
2. **严格密文/连接形状**
   - `parseSnapshotCiphertext` 在插入前校验 `enc:` 前缀、4 段、iv 24 hex、tag 32 hex、ciphertext 非空偶数 hex；`enc:not-real-ciphertext`、`enc:`、`enc:::`、`enc:zz:zz:00`、空 ciphertext、明文连接串全部拒绝。
   - 解密后再要求 JSON 为纯对象；无可解/错 key/畸形 JSON 一律失败且无半导入。
3. **reader 不造假空连接**
   - memory/SQLite/PG 的 `datasources.get` 统一走 `readStoredConnection`：解密或 JSON 失败抛稳定脱敏错误（`SQLAPI_VALIDATION_FAILED`，不含 secret/URL），不再返回 `{}`。SQLite/PG 以“同库换 key 重开”实际入口验证。
4. **预算统一归一化**
   - 三 backend 的 `exportSnapshot` 与 `importSnapshot` 都经 `normalizeBudgets`：`null`/`Infinity`/unsafe integer/hard-limit 拒绝，不再 `??` 兜底。
   - memory export 用 `for...of` 对容器逐条 `counter.add(deepClone(item))`；SQLite `readAllCollections` 用 `StatementSync.iterate()` 流式逐条计数；PG `readCollection` 逐行 `counter.add(mapped)`，13 表共用同一 record/byte 预算，超限立即停止读取并回滚，不再“读完再计数”。
5. **同一总期限覆盖全阶段**
   - 入口同步捕获输入后建立唯一 `createSnapshotDeadline`（`performance.now` 单调时钟）。
   - memory/SQLite：队列等待 `enqueueBounded` + `raceDeadline` 有界，取到后仍 `assertAlive("queue")`；memory 最终检查在 `mutate` 的 `committed = draft` 换入前；SQLite 每条 insert 检查 + COMMIT 前 `assertAlive("commit")`。
   - SQLite `busy_timeout` 由剩余预算推导（`min(5000, remaining-20)`）并在 finally 还原，BEGIN IMMEDIATE/COMMIT 的锁等待不会再默认等 5 秒；BUSY 映射为稳定 lock timeout。
   - PG：`checkout` 先判预算再 `pool.connect()`（过期不再申请连接，无晚到连接泄漏）；`withSerializedTransaction` 的 `await ready`、BEGIN、`pg_advisory_xact_lock`、事务内每条语句、COMMIT 前检查都接同一 deadline；超时销毁连接；ROLLBACK 用独立 5s 专用预算，不被已过期 snapshot 期限阻塞；导出/导入的每条 SELECT/INSERT 都用 `remaining`。
   - nested：PG 在外层 `store.transaction` 内 import 时沿用外层事务，取两者更紧的 deadline；外层回滚则嵌套 import 全部回滚（实际 PG 测试）。
6. **review-91 测试设计修正**
   - blocker 统一为 `{ready, done}`：`ready` 只在真正持有队列槽 / management advisory lock / `ACCESS EXCLUSIVE` 表锁之后 resolve；`done` 在 finally 有界 await，绝不留下晚到未处理拒绝。
   - PG 导出负向用真实 `LOCK TABLE <schema>.apis IN ACCESS EXCLUSIVE MODE`（独立连接）阻塞读；未给导出新增任何管理锁。

## 真实负向证据

| 场景 | 机制 | 断言 |
|---|---|---|
| memory/SQLite import 排队等待超预算 | 先持各自串行事务槽（ready 后计时） | 有界超时、原断言错误、目标 0 对象 |
| PG import 等 management advisory lock | 另实例 `store.transaction` 持锁，ready 后计时 | 有界超时、目标 0 对象 |
| PG export 读被表锁阻塞 | `ACCESS EXCLUSIVE` on `<schema>.apis` | 有界超时、导出不返回数据 |
| PG 慢 insert 超预算 | schema 内 `BEFORE INSERT` 触发器 `pg_sleep(0.15)` | 有界超时、已插入行全部回滚、目标 0 对象 |
| 提交前过期 | 单调时钟在第 N 次读取处过期（N 由同输入成功运行校准，两次校准一致） | phase 落在 commit/transaction-commit，目标 0 对象 |
| SQLite 外写锁 | 第二个 `DatabaseSync` `BEGIN IMMEDIATE` | 有界超时、目标 0 对象 |

## 明确边界（如实声明）

- **COMMIT 已发送但应答丢失**属数据库结果未知：本包不承诺此时目标 0 对象，也不自动重试/清空；此时必须先查询目标再决定，负向“0 对象”只针对提交前过期、锁等待与慢 insert 这类确定未提交的情况。
- memory 状态为进程内且 import 校验后才换入，结构上不存在“存了错 key 密文”的路径；其 reader 不返回空连接由共享 helper 单元测试直接验证。
- 快照仍是内部受控对象，未落地为文件/CLI 输出；正式 config/CLI/HTTP 接入（review-09）未启动，G1 与整个 Store 均未宣称完成。
- 未改 package/锁、crypto.js、config/CLI/HTTP、备份工具与他方模块。

## Review 96 追加（2026-10-05）

### 两项失败的定位与修复

1. **PG checkout 超预算未映射为总期限超时**（root 日志 `default-pg-review91.log`：`the error must be a total-budget timeout`，实际 `timedOut=undefined`）。根因：`checkout(snapshotDeadline, phase)` 虽然按剩余期限设置 timer，但回调固定构造 `SQLAPI_DATASOURCE_UNAVAILABLE`。
   - 修复：`phaseBudget()` 现在同时返回“哪一侧是约束”——剩余预算更紧时返回 `deadlineLimited`。`checkout` 与 `boundedQuery` 只在**总期限更紧**时抛 `snapshotDeadline.expiredError(phase)`（带 `timedOut=true`、`phase`）；自身 `connectTimeoutMs`/`statementTimeout` 更短时仍报连接失败/`SQLAPI_TIMEOUT`。driver、auth、业务错误一律不改成 timeout。
   - 新增负向（实际占满池）：`max:1` 的 store 由 blocker 持有唯一连接 700ms，`importSnapshot(..., {totalTimeoutMs:150})` 的 checkout 必须在 150ms 内以 `timedOut=true`、`phase='checkout'` 失败；随后断言迟到连接被 `release(true)` 销毁（`poolStats().totalCount===0`）、store 仍可用、目标 0 对象、`unhandledRejection` 为 0。
2. **stalled proxy 测试在准备阶段失败**（`pg-store-network.test.js:185`，`SQLAPI_TIMEOUT ... during migration`）。根因：整项 store 用 200ms 语句预算，准备期的 migration/version 语句在并行完整套件负载下偶尔超过 200ms。
   - 修复（仅测试预算，不改生产默认）：准备与故障共用 `PREPARE_AND_FAULT_TIMEOUT_MS = 1200`（准备有合理预算），`connectTimeoutMs` 保持 1000。
   - 保证真正进入故障：`proxy.block()` 后首个 stalled SELECT 断言**耗时下限 ≥600ms 且 <4000ms**（下限证明确实进入阻塞路径，而非提前因其它原因失败），随后才验证 probe 降级与 transaction 本地期限；commit 注入延迟提高到 `1200+800=2000ms`，大于本地期限。

### 命令与结果

| 命令 | 结果 | 自然退出/清理 |
|---|---|---|
| `node --test tests/store-snapshot/memory.test.js tests/store-snapshot/sqlite.test.js` | 39/39 pass, 0 fail, 0 skip | 无外部进程 |
| `npm run test:postgres -- tests/integration/pg-store-network.test.js tests/integration/pg-store-snapshot.test.js` | 30/30 pass, 0 fail, 0 skip | 16.14 启动→自然停库→清理 |
| `npm run test:postgres`（完整默认，一次） | **178 tests / 177 pass / 1 fail / 0 skip** | 16.14 启动→自然停库→清理，日志 `.cache/review/deepseek-g1-default-pg-after-96.log` |

两项 review-96 失败在完整默认运行中均已通过（network stalled-proxy、snapshot import-wait）。本次唯一失败**不在 Store/snapshot 范围**：

- `tests/integration/harness-lifecycle.test.js:421` “harness lifecycle finishes and exits naturally without process.exit”：`duration_ms=180022`，`'timeout' !== 0`，子进程已打印 `PROBE_RESULTS start-stop,cancel:true,probe:true` 但 `PROBE_ACTIVE ["PipeWrap","PipeWrap","PipeWrap","PipeWrap","ProcessWrap"]`，即 probe 结束后仍有 4 个管道与 1 个进程句柄存活导致未自然退出。属 PG harness/runner 所有权，未越权修改；该测试在更早一次完整默认运行（173 项）中曾通过，故为环境/偶发，如实保留日志与事实。此前另一次完整默认运行还出现过 cluster `idp-sync` 启动失败（cluster 模块所有权），同样保留、不声称从未失败。

### 边界

- 未为通过测试追加生产管理锁、未放宽断言、未靠重试至绿；COMMIT 应答丢失的结果未知边界继续有效。
- G1 与整个 Store 仍未宣称完成；正式 09 仍待 G0 门槛，本次不启动。
