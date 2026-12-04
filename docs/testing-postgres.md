# 真实 PostgreSQL 测试说明

本文说明本仓库如何运行真实 PostgreSQL 集成测试。测试只使用合成的隔离 schema 与合成数据，不使用任何真实业务数据，也不会在 `src/` 里出现测试专用变量。

## 1. 命令

| 命令 | 用途 | 缺少数据库时的行为 |
|---|---|---|
| `npm run test:unit` | kernel / cli / server 单元测试 | 不包含 integration，不需要数据库 |
| `npm run test:postgres` | **自包含真实 PG**：自动启动、运行、停止 | 自动启动 embedded PostgreSQL，无需人工准备 |
| `npm run test:integration` | 使用已有 PG 实例运行 integration | 未配置 `DATAAPI_TEST_PG_URL` 时**直接失败**（不跳过） |

`npm run test:unit` 不包含 `tests/integration/**`，因此单元测试不会出现因缺数据库而 skip 的用例。

## 2. 自包含入口 `npm run test:postgres`

使用 devDependency `embedded-postgres`（`16.14.0-beta.17`，真实 PostgreSQL 二进制，来自 zonky embedded-postgres-binaries）：

- 版本：PostgreSQL `16.14`（与 CI service 的 `postgres:16-alpine` 同一大版本）。
- 依赖版本在 `package.json`/`package-lock.json` 精确锁定为 `16.14.0-beta.17`（beta 版本不使用范围符号），避免工具随环境漂移；每次运行会记录真实 `server_version`。
- 端口：每次运行随机分配一个空闲端口，并显式 `listen_addresses=127.0.0.1`，只监听 loopback。
- 用户：`postgres`；数据库：`dataapi_test`。
- 密码：每次运行随机生成，仅作为测试密码通过环境变量传入子进程；日志只打印脱敏后的连接串（`postgresql://postgres:***@127.0.0.1:<port>/dataapi_test`）。
- 数据目录：`%TEMP%/dataapi-pg-test-<随机>`。删除授权只覆盖**本次进程创建并登记**的目录：临时根目录本身、其他临时目录、以及同前缀但不属于本次运行的残留目录都会被拒绝。
- 进程归属：每个实例的**唯一临时目录就是所有权标识**。清理前按「PostgreSQL 二进制名（postgres/initdb/pg_ctl）+ 命令行包含本实例目录」精确匹配，只终止本实例的进程；同一进程内并行启动多个实例时互不影响，也不会命中 node/PowerShell/ps 等辅助进程。枚举失败按未知状态处理（保留目录并报错），不会当成「没有进程」。
- 自有进程回收：harness 自己记录 spawn 出来的 PG 子进程及其 `close` 事件（Node 22 没有 `_closed`，不能用 `exitCode` 冒充管道已关闭）；停服不使用 embedded-postgres 自带的 `stop()`（它 spawn 的 taskkill 助手不保存引用、默认管道不消费），改为 harness 自己发起的**有界同步 taskkill**，等待 `close`、必要时强制终止，并显式释放 stdout/stderr 句柄，保证事件循环能排空。未观测到 `close` 的迟到订阅用「退出已记录且所有 stdio 已结束/销毁」判定，不使用内部字段。
- 助手边界：进程枚举（PowerShell/ps）改用 `spawnSync` 有界执行且只在目录删除失败时作为兜底，不再在正常清理路径留下助手进程与管道；taskkill 同样有界，不会在助手自身停滞时无限等待。
- 失败生命周期：从创建临时目录开始，`import`/`initdb`/`start`/建库/版本探测任一环节失败都会先终止本实例进程（先确认退出，再删目录），只有成功返回的句柄才把清理责任交给调用方。`stop()` 幂等且可重试，成功前不标记已停止；进程已退出时不会卡在 `stop()`。
- 启用期限：启动有**总期限**（`startupTimeoutMs`，默认 120000，可用 `DATAAPI_PG_STARTUP_TIMEOUT_MS` 覆盖），探测另有**独立短期限**（`probeTimeoutMs`，默认 5000），两者都做严格正整数校验；卡住的 `initdb`/`start`/建库/探测都有界结束并走同一清理路径。默认探测本身也带连接与查询期限并保证关闭 client。
- 启动期取消：runner 在任何资源创建之前就注册 SIGINT/SIGTERM 处理，并把取消状态传给 harness；启动在 `initdb`、`server start`、建库、版本探测、交接阶段边界检查取消，取消优先于总期限，命中后走同一条清理路径再以 130/143 退出。第二次信号立即退出，属紧急路径，不保证资源清理。
- 并发关闭：同一个句柄的多个 `stop()` 共用一次在途清理，不会重复删除目录；失败的尝试不被缓存，后续 `stop()` 可以重试。
- 退出码真实性：embedded-postgres 会加载 `async-exit-hook`，其监听器会把任何非零退出码改写为 0，并在 `exit` 事件同步调用异步钩子报错；harness 在该模块加载时移除这些监听器，确保测试失败时 runner 以非零退出（CI 能真实失败），且进程自然结束、无残留 timer/socket。
- root 环境：检测到以 root 运行时（部分 CI 容器），显式启用 `createPostgresUser` 以便真实二进制可以启动，不会跳过或改用 mock。
- 全部子进程（`initdb` / `postgres` / `taskkill`）以隐藏窗口方式启动。
- 进程释放：runner 只注册一次 SIGINT/SIGTERM 转发，并在子进程结束时移除自己的监听；子进程启动失败、parent 收到终止信号都会走有界清理并保留非零退出码。

启动后脚本把连接串写入子进程环境变量 `DATAAPI_TEST_PG_URL`，再运行 `tests/integration/**/*.test.js`。

### 选择测试

位置参数会替换默认的 integration 全量 glob，可指定单个文件或自定义 glob：

```bash
npm run test:postgres -- tests/integration/pg.test.js
npm run test:postgres -- "tests/store-contract/**/*.test.js"
npm run test:postgres -- --test-name-pattern="statement timeout"
```

未识别的 `--flag`（如 `--test-name-pattern`）会转发给 `node --test`。

本地验证启动期取消（Windows 无法投递 POSIX 信号，使用可控注入）：

```bash
DATAAPI_PG_TEST_INJECT_SIGNAL=SIGTERM DATAAPI_PG_TEST_INJECT_SIGNAL_AFTER_MS=800 \
  node scripts/run-pg-tests.js --embedded tests/integration/does-not-matter.test.js
```

该注入钩子仅用于测试；正常运行时不要设置。Linux CI 直接对 runner 发送真实 `SIGTERM` 验证同一路径（Windows 不支持相同的 POSIX 信号语义，因此本地用注入而不是声称为真实信号）。

不传位置参数时默认运行 `tests/integration/**/*.test.js`；当 `tests/store-contract/` 目录存在时（G1 起）会自动一并运行 `tests/store-contract/**/*.test.js`，同一套真实 PG 覆盖 integration 与 store-contract。

## 3. 复用已有 PostgreSQL

设置 `DATAAPI_TEST_PG_URL` 后运行严格入口：

```bash
# 仅示例，密码请用本地测试库的密码自行填入，不要写入仓库
export DATAAPI_TEST_PG_URL="postgresql://testuser:<password>@127.0.0.1:5432/dataapi_test"
npm run test:integration
```

`npm run test:integration` 等价于 `node scripts/run-pg-tests.js --strict-env`：只要连接串缺失就退出码非 0，绝不静默跳过。仓库根的 `docker-compose.test.yml` 可用于本机起一个 PG 16 服务。

连接串只允许 `ssl` / `sslmode` 查询参数，其余参数（如 `options`、`application_name`）会被数据源注册拒绝。

## 4. 隔离与清理

- 每个测试文件在本轮连接的测试库内创建一个随机 schema（`dataapi_it_<随机>`），所有连接使用同一真实 PG/数据库，因此数据源连接池能直接看到该 schema；不使用跨连接的 `TEMP TABLE`。
- 测试结束（含失败）只 `DROP SCHEMA IF EXISTS "<随机 schema>" CASCADE`，并断言该 schema 已不存在；不触碰其他 schema 或非测试数据。

## 5. 供后续 store-contract 复用的 helper

`tests/integration/helpers/postgres.js` 提供：

| 导出 | 说明 |
|---|---|
| `hasTestPostgresEnv()` / `requireTestPostgresUrl()` | 检查/读取 `DATAAPI_TEST_PG_URL`，缺失时抛出明确错误 |
| `getTestPostgresConnection()` | 返回 `{ url, host, port, database, user, password }` |
| `pgClientConfig(connection, overrides)` | 生成 `pg` 的 Pool/Client 配置 |
| `randomSchemaName(prefix)` / `createSchema` / `dropSchema` / `schemaExists` | 随机 schema 生命周期 |
| `withTestSchema(connection, run, options)` | 创建随机 schema、执行回调、自动清理 |

后续 `tests/store-contract/**` 用例可直接 `require("../integration/helpers/postgres")` 复用同一真实 PG；默认入口会自动包含该目录，也可用 `npm run test:postgres -- "tests/store-contract/**/*.test.js"` 单独运行。`tests/integration/pg-store*.test.js` 由 G1 代理编写，harness 与 helper 不需要改动。

harness 的可控注入点（仅测试用，正常路径不设置）：

| 注入点 | 用途 |
|---|---|
| `onTempDirCreated(path)` | 让测试只针对本次实例的目录做断言，不扫描全局临时目录 |
| `shouldCancel()` | 在启动阶段边界触发取消，验证清理路径（Windows 无 POSIX 信号时使用） |
| `probe` / `probeTimeoutMs` | 注入卡住的探测步骤，验证独立探测期限与释放 |
| `startupTimeoutMs` | 总启动期限，验证早期阶段（`initdb`/`start`）被期限终止 |
| `adapters.{isAlive,killTree,stopCluster}` | 注入取消失败，验证「未确认退出就不删目录且可重试」 |

`scripts/lib/pg-lifecycle-probe.js` 是自然结束探针：它跑一段启动/停止/取消/探测期限流程后**不调用 `process.exit`**，靠打印 `PROBE_BEFORE_EXIT` 证明事件循环真正排空；harness 测试会以有界子进程运行它，防止残留 timer/socket 掩盖问题。

## 6. CI

`.github/workflows/ci.yml` 中与本手册相关的三个 job（该文件的完整 job 列表以文件本身为准）：

1. `unit`：`npm run test:unit`。
2. `postgres-service`：启动 `postgres:16-alpine` service，设置 `DATAAPI_TEST_PG_URL` 后运行 `npm run test:integration`（必须运行，缺环境即失败）。
3. `postgres-embedded`：运行 `npm run test:postgres`，用 embedded 二进制验证自包含入口在 Linux 上同样可用。
