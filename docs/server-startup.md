# DataAPI Studio 服务启动说明（PostgreSQL 默认）

本文说明 `dataapi server start` / `dataapi server bootstrap` 的存储选择、必填配置与关闭语义。结论先行：**配置默认的存储类型是 PostgreSQL**；缺少连接 URL 时服务直接拒绝启动，不会回退到 SQLite 或内存，也不受 `NODE_ENV` 影响。SQLite 与内存都是**显式**选择。

## 1. 默认行为

| 项目 | 默认值 | 说明 |
|---|---|---|
| `store.type` | `postgres` | 未写 `store` 段时使用 |
| `store.urlEnv` | `DATAAPI_STORE_PG_URL` | 只配置**变量名**，URL 值从进程环境读取 |
| `store.schema` | PostgreSQL 的 `public` | 可用 `store.schema` 指定独立 schema |

缺少 `DATAAPI_STORE_PG_URL` 时启动失败并返回 `SQLAPI_VALIDATION_FAILED`，错误信息只包含变量名，不含 URL、密码或连接串。

PostgreSQL 部署默认是**共享协调**模式：业务限流、认证失败计数、保留清理、数据源健康检查与清理任务都由 PostgreSQL 承载，多实例合计同一份额度。SQLite 与内存明确是单实例，不宣称任何共享能力。

## 2. 必需的环境变量

```bash
# 存储连接串（必填；值不写入配置文件、不打印）
export DATAAPI_STORE_PG_URL="postgresql://<user>:<password>@<host>:5432/<database>"

# 凭据加密密钥与参数哈希密钥（生产必填，缺一即拒绝启动）
export DATAAPI_SECRET_KEY="<32 字节以上随机串>"
export DATAAPI_PARAM_HASH_KEY="<32 字节以上随机串>"
```

`DATAAPI_DEV_INSECURE=1` 只用于本地开发，会同时关闭生产密钥校验，启动时会打印安全警告。测试环境（`NODE_ENV=test`）不改变存储类型选择，只影响密钥校验与开发密钥回退。

### 变量名规则（`store.urlEnv` / `secrets.secretKeyEnv` / `secrets.paramHashKeyEnv`）

这三个字段只接受**环境变量名**，不接受变量值：

- 以字母或下划线开头，之后只能是字母、数字、下划线；
- 最长 128 个字符。

把 URL、密码或其它值误填进这些字段，会在**配置解析阶段**直接被拒绝，错误只说明字段名与规则，不回显输入值，也不会创建连接池；因此连接串与密码不会出现在启动日志或 CLI stderr。

## 3. 启动与首次管理员

```bash
# 首次初始化（写入配置里指定的存储）
node src/cli/bin.js server bootstrap --config studio-server.yaml --admin admin --json

# 启动服务
node src/cli/bin.js server start --config studio-server.yaml
```

- `server bootstrap` 只在存储中**没有任何账号**时创建首个 platform-admin，并打印一次性的 Author Token；已有账号时直接失败，不重复打印 token。
- 一次性 token 只在创建时输出一次；也可用 `--token-file <path>` 以 `0600` 写入文件。
- `server start` 输出 `Studio Server listening on http://<host>:<port>`。
- 两者都使用配置里的 `store` 段（默认 PostgreSQL），不再强制 SQLite。

## 4. 存储配置键

每个键只对相应类型有效，把不适用键写进去会被拒绝（不会静默忽略）。

| 键 | 适用类型 | 范围 / 说明 |
|---|---|---|
| `type` | 全部 | `postgres` \| `sqlite` \| `memory` |
| `urlEnv` | postgres | 环境变量名（按上文规则校验）；默认 `DATAAPI_STORE_PG_URL` |
| `schema` | postgres | PostgreSQL schema 名（非空字符串，须符合标识符规则） |
| `max` | postgres | 连接池上限，整数 1–100 |
| `connectTimeoutMs` | postgres | 整数 1–3600000 |
| `queryTimeoutMs` | postgres | 整数 1–3600000（服务端 statement timeout） |
| `idleInTransactionTimeoutMs` | postgres | 整数 1–3600000 |
| `closeTimeoutMs` | postgres | 整数 1–3600000 |
| `path` | sqlite | SQLite 数据库文件路径 |

## 5. 共享协调配置（cluster）

`cluster` 段只对 PostgreSQL 生效；SQLite/内存不受影响。所有值在创建任何资源之前严格校验，非法配置直接拒绝启动。

| 键 | 默认 | 范围 | 说明 |
|---|---|---|---|
| `poolMax` | 4 | 1–100 | 协调连接池上限，与存储池分开计算；PostgreSQL 时至少为 2 |
| `maxConcurrentJobs` | 1 | 1–64 | 同时运行的协调任务数，必须 ≤ `poolMax - 1`，始终留至少一条连接给限流判断与状态查询 |
| `connectTimeoutMs` | 5000 | 1–600000 | 协调池取连接预算 |
| `statementTimeoutMs` | 10000 | 1–600000 | 协调语句预算 |
| `lockTimeoutMs` | 5000 | 1–600000 | 行锁等待预算 |
| `closeTimeoutMs` | 5000 | 1–600000 | 协调栈关闭预算 |
| `retentionIntervalMs` | 86400000 | 0–604800000 | 保留清理周期，0 关闭调度 |
| `healthIntervalMs` | 60000 | 0–604800000 | 数据源健康任务周期，0 关闭调度 |
| `janitorIntervalMs` | 300000 | 0–604800000 | 过期窗口与任务历史清理周期，0 关闭调度 |
| `healthBatchSize` | 20 | 1–1000 | 每轮从数据库读取的候选页大小（SQL `LIMIT`），不是全量读取 |
| `healthConcurrency` | 2 | 1–16 | 每页并发探针数 |
| `healthDeadlineMs` | 30000 | 1–600000 | 一轮健康检查总期限：候选读取、版本读取、探针与结果写入共用同一预算 |
| `jobDeadlineMs` | 30000 | 1000–600000 | 保留清理/清理任务单次运行的业务期限 |

任务行为：

- 每个任务用 session advisory lock 保证同一时刻只有一个实例在执行；接替、失败与取消都以 PostgreSQL 状态为准，本地内存不参与选主。
- 保留清理的删除与对应审计在同一条受运行约束的事务内完成：任务行在事务内被锁定并核对当前运行，运行被接替、取消或超出预算时整笔回滚。
- 数据源健康任务只把**实际探针成功**记为健康；除 `healthy`/`unhealthy`/`unconfigured` 外，读取时还会按当前数据源的存在性、版本与启用状态给出 `stale`/`disabled`/`deleted`。超过期限或未完成的轮次按失败记录，不会冒充成功。
- `identity-sync` 需要真实企业身份提供方，属于 G3；当前一律显示为未配置，不会伪造同步成功。

### 单机试点：SQLite

```yaml
store:
  type: "sqlite"
  path: "dataapi.sqlite"
```

或命令行显式指定：

```bash
node src/cli/bin.js server start --config studio-server.yaml --db dataapi.sqlite
```

### 临时运行：内存

```yaml
store:
  type: "memory"
```

或：

```bash
node src/cli/bin.js server start --config studio-server.yaml --ephemeral
```

内存存储数据在进程退出后丢失，只用于本地演示或测试。

## 6. 启动顺序与关闭

- `createStudioServer` 仍同步返回对象；`listen()` 会先等待存储 `ready` 并核对真实迁移版本，通过后才绑定端口。
- 存储初始化失败（连接失败、数据库版本比构建更新等）不会占用监听端口，并会关掉该实例**自己创建**的存储连接池与数据源资源；调用方注入的存储/数据源不会被关闭。
- 定时清理（retention）只在存储就绪后启动；初始化失败不会留下计时器。
- `SIGINT` / `SIGTERM` 触发有界优雅关闭：等待关闭完成后进程自然退出，不会在收尾未完成时提前退出；第二次信号不再等待。
- 信号监听在**资源创建之后、第一次异步初始化之前**登记，因此初始化阶段收到信号同样会取消启动：不再新建管理员、不再监听端口，并关闭已经创建的自有存储/数据源；CLI 只移除自己登记的监听器。
- 取消只阻止**取消之后新开始**的操作。信号到达前已经提交的操作（例如 `bootstrapAdmin` 的事务已提交）可能已经生效，命令会如实说明"操作已成功、但关闭未确认或被取消"，不会声称已撤回；尚未提交的事务会随连接池关闭由数据库回滚。
- 初始化或监听失败时先关闭自有资源；若关闭本身也失败，命令以非零码退出并明确报告"关闭未确认"，同时保留原始启动错误。

## 7. 只暴露非敏感信息

`GET /readyz` 返回真实的迁移就绪状态（await 实际值，不把未决 Promise 当成就绪）。

`GET /manage/settings`（需 platform-admin 或 api-admin）返回生效配置，其中包括：

| 字段 | 含义 |
|---|---|
| `storeType` | `postgres` / `sqlite` / `memory` |
| `storeSchemaVersion` | 存储代码 schema 版本（无法确定时为 `null`） |
| `storeSchema` | PostgreSQL schema 名（非 PostgreSQL 为 `null`） |
| `cluster` | 真实协调模式：PostgreSQL 为 `{ enabled: true, mode: "postgres-shared", schema, coordinationPool, budgets, rateLimit, authFailure, health, scheduler, jobBudget }`；SQLite/内存为 `{ enabled: false, mode: "single-instance" }` |

`GET /manage/system/jobs`（仅 platform-admin）返回任务注册表与持久化状态/历史；`GET /manage/system/jobs/<name>/history` 返回单任务历史；`GET /manage/system/health` 返回每个数据源当前健康视图（含 `stale`/`disabled`/`deleted`）。只读 auditor 角色属于 G3，当前未接入，因此不虚构该权限。

settings、readyz 与上述接口都不返回连接 URL、主机端口、用户名、密码或驱动错误文本；`secrets` 段只返回变量名与“是否已配置”。

## 8. 验证

```bash
# 单元测试（含配置与服务工厂，不连接数据库）
npm run test:unit

# 真实 PostgreSQL 启动/CLI 集成测试（自包含嵌入式 PG）
npm run test:postgres -- tests/integration/pg-server-startup.test.js

# G2 共享协调（真实双 HTTP + 同一 PostgreSQL）
npm run test:postgres -- tests/integration/pg-g2-serving.test.js
```

更完整的真实 PostgreSQL 测试说明见 [testing-postgres.md](testing-postgres.md)。
