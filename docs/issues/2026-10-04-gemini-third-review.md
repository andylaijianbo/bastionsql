# 第三轮复审：bebcb3f（review-and-settings）

**日期**：2026-10-04
**前置**：[第一轮](2026-10-03-gemini-mvp-review.md)、[第二轮](2026-10-04-gemini-fix-review-and-settings-gaps.md)
**测试现状**：`npm run test:unit` → 166 个，165 通过，0 失败，1 跳过（PG 集成测试，无 PG 环境）。Playwright 未跑。

> [!IMPORTANT]
> **给执行者（Gemini）的规则（沿用）**
> - 验收测试没通过就不要写"完成"。
> - 不得编造数据；设置页**只展示服务器真正在强制执行的值**（ADR-0024）。
> - 每修一项补一个修复前会失败的回归测试。
> - 行号为近似值，以函数名为准。

---

## 0. 结论

第二轮的大项基本落地了：debug 接口改为取服务端定义并做静态分析 + 字段过滤 + 写 invocation；`authorizeApiAction` 团队范围；精确角色匹配；`bindings/consumers` 字段白名单；默认密钥 `!NODE_ENV` 漏洞已关闭；`dataapi server start / bootstrap`、账号/Token/数据源/审计端点、`/healthz` `/readyz`、ADR-0025、MCP 通知 202、工作台"设置"页都有了。

**但是**这轮新增的"设置/运维"功能里有几处**名不副实**（配置文件和设置页展示的值没有真正生效），还有几处**新的权限与数据缺陷**：

| 类别 | 一句话 |
|---|---|
| 配置不生效 | `studio-server.yaml` 里的 `limits / retention / cors` 基本没被执行；设置页展示的是写死的假值 |
| 权限缺陷 | 任何 developer/reviewer 可吊销**任何人**的 Author Token；角色快照在 token 里，降权不生效；`owner` 用子串匹配 |
| 数据缺陷 | SQLite 数据源 `update` 可能抹掉连接凭据；SQLite 无迁移机制、未启用 WAL（ADR 却声称） |
| SSRF 防护 | `validateHost` 可被 `connectionString` 的 `?host=` 绕过；pg 配置被原样透传 |
| 工作台 | UI 在"本地 `serve`"与"Studio Server"之间割裂：两边各缺一半接口 |

---

## 1. P0 —— 权限与数据安全

### N1 任何 developer / reviewer 都能吊销任何人的 Author Token
- **位置**：[`src/server/http/index.js`](../../src/server/http/index.js) `resource === "tokens"` 的 `revoke`（约 L841）；[`identity/index.js`](../../src/server/identity/index.js) `revokeAuthorToken`
- **问题**：`checkRole(actor, [PLATFORM_ADMIN, DEVELOPER_OWNER, REVIEWER])` 之后，直接按 `resourceId` 吊销，**没有校验该 token 属于 actor**。developer 可以把 platform-admin 的 token 吊销掉（拒绝服务），甚至在 bootstrap 之后让系统失去唯一管理员。另外 `revokeAuthorToken` 先把传入值当 id 吊销，失败再当原始 token / hash 尝试，语义混乱。
- **修复**：吊销前 `get(tokenId)`；非 platform-admin 只能吊销 `accountId === actor.id` 的 token，否则 403；函数只接受 id，不再接受原始 token（"吊销自己当前使用的 token"可以单独提供 `/manage/tokens/current/revoke`）。
- **验收测试**：developer 吊销 admin 的 token → 403；吊销自己的 → 200 且该 token 之后 401。

### N2 Token 里保存角色快照，降权/停用角色后仍然有效
- **位置**：`authenticateAuthor` 返回 `tokenInfo.roles || account.roles`、`tokenInfo.team || account.team`
- **问题**：`PATCH /manage/accounts/:id` 把某人从 `platform-admin` 降为 `developer-owner` 后，他已签发的 token（默认 30 天，bootstrap 365 天）**仍带着旧角色**。团队变更同理。
- **修复**：认证时角色和团队**一律取账号当前值**（`account.roles / account.team`），token 表不存角色；停用账号已生效，保留。
- **验收测试**：签发 token → 降权 → 同一 token 调用 platform-admin 才能做的接口 → 403。

### N3 `owner` 子串匹配导致越权
- **位置**：`isApiVisibleToActor`：`String(api.owner).includes(actor.id)`
- **问题**：账号 id `al` 能匹配 owner 为 `alice` 的 API；`a`、`dev` 等短 id 几乎可以看到所有人的 API（含候选定义、invocation）。
- **修复**：只做精确相等（`api.owner === actor.id`），或规范化为 `ownerIds: string[]` 后用 `includes`。
- **验收测试**：owner=`alice` 的 API 对账号 `al`（developer-owner、不同团队）不可见。

### N4 首次 propose 即"抢占" API id
- **位置**：`POST /manage/apis/:id/candidates` 中 `store.apis.upsert({ id: resourceId, ownerTeam: actor.team ...})`
- **问题**：任何 developer 可以对任意不存在的 id 创建 API 并成为 owner；若 id 是别的团队计划使用的名字（或与已有路由语义冲突）即被占用；id 没有格式校验。
- **修复**：校验 id（`^[a-z0-9][a-z0-9-]{2,63}$`）；新建 API 需要 `ownerTeam` 属于 actor 的团队（已是），并写审计 `api.create`；可选：platform-admin 预先登记 API 才允许 propose（MVP 可以保持自动创建，但必须有格式校验 + 审计）。
- **验收测试**：非法 id（含 `/`、`..`、过长）→ 400；创建新 API 产生审计事件。

### N5 SQLite 数据源 `update` 的凭据与字段问题
- **位置**：[`src/server/store/sqlite.js`](../../src/server/store/sqlite.js) `datasources.update`（约 L713）；[`datasource/index.js`](../../src/server/datasource/index.js) `update`
- **问题**：
  1. `let encConn = existing.connection_enc;` —— `existing` 来自 `this.get()`，里面没有 `connection_enc` 字段（只有已解密的 `connection`），值为 `undefined`。**只改名称/状态而不改 connection 的 PATCH 会把加密连接串写成 NULL/抛绑定错误，等于丢失凭据**（请用测试证实）。
  2. `{ ...existing, ...patch }` + `{...patch, status}`：patch 里可以改 `id`、`dialect`、`status`（手动设为 `connected` 绕过连接检查）。
- **修复**：update 前读取原始行的 `connection_enc`；仅允许 `name`、`connection` 两个字段；`status` 只能由服务端连接检测写入；`dialect` 不可变。
- **验收测试**：注册数据源 → `PATCH {name:"x"}` → 之后 `executeQuery` 仍能连接（或集成测试里 testConnection 仍 ok）；PATCH `{status:"connected"}`/`{dialect:"mysql"}`/`{id:"other"}` 被忽略或 400。

### N6 数据源主机白名单可被绕过，且连接配置被原样透传
- **位置**：`validateHost`、`register / update / testConnection / executeQuery`（`new Pool(connConfig)`）
- **问题**：
  - `validateHost` 对 `connectionString` 只取 `URL.hostname`，而 `pg` 支持 `postgres://u:p@allowed.internal/db?host=169.254.169.254` 等查询参数覆盖 host；该写法不会被检测到。
  - `allowedHosts` 为空/未配置时**全部放行**（仅挡 `169.254.*`）；`localhost`、`127.0.0.1` 被写进示例配置白名单；IPv6 元数据地址、私网段、DNS 解析后落到内网地址（DNS rebinding）均未处理。
  - `connection` 对象被原样传给 `pg.Pool`：调用方可以注入 `options`（如 `-c default_transaction_read_only=off`）、`ssl`、`application_name`、`statement_timeout`、`host` 数组等，破坏"服务端强制只读/超时"的前提。
  - `testConnection` 把驱动的 `err.message` 原样返回（可泄露内网拓扑 / 认证细节）。
- **修复**：
  - 把连接信息规范化为白名单结构 `{host, port, database, user, password, ssl}`；`connectionString` 先解析成该结构，**拒绝任何额外查询参数**；再校验 host。
  - 生产默认：`allowedHosts` 必须显式配置；为空则拒绝注册（`DATAAPI_DEV_INSECURE=1` 例外）。
  - 解析 DNS 后检查是否落入回环/链路本地/私网（除非 host 在白名单内）；连接时使用已校验的地址。
  - 执行时由服务端强制 `BEGIN READ ONLY` 之外再 `SET LOCAL default_transaction_read_only=on`（防止连接选项覆盖），并忽略调用方提供的 `options`。
  - `testConnection` 只返回稳定的错误分类（`unreachable / auth_failed / timeout`），详情写服务端日志。
- **验收测试**：`connectionString` 含 `?host=`/`?options=` → 400；`connection.options` 被拒绝；白名单为空且非 dev 模式 → 拒绝注册；测试连接失败响应中不含驱动原文。

---

## 2. P1 —— 配置与设置"名不副实"

### N7 `studio-server.yaml` 大部分配置没有生效
- **位置**：[`src/cli/dataapi.js`](../../src/cli/dataapi.js) `server start`（约 L469–533）；`http/index.js` `/manage/settings`
- **问题**：
  | 配置项 | 现状 |
  |---|---|
  | `listen`、`store.path`、`allowedHosts` | ✅ 生效 |
  | `cors.enabled` | ❌ 未读取；`/svc/**` 的 `Access-Control-Allow-Origin: *` 仍然写死在代码里 |
  | `limits.*`（`maxMaxRows` 等） | ❌ 传入 `createStudioServer({limits})` 后**无人使用**；执行层直接用定义里的 `api.limits.maxRows / timeoutMs`（`execution/index.js` L252–253），**没有服务端上限** |
  | `retention.*` | ❌ 完全没有清理任务 |
  | `secrets.*Env` | ❌ 环境变量名固定写死，配置项无效 |
  | `/manage/settings` 返回值 | ❌ 全是硬编码字面量（`maxMaxRows:1000`…），**不是读配置，也不是生效值**；`environment:"prod"` 写死 |
- **违背**：ADR-0024"治理/设置只展示被强制执行的状态"；设置页向管理员展示了一个并不存在的约束，比没有更糟。
- **修复**：
  1. 新增 `loadServerConfig(file, env)`：校验 schema（未知键报错）、合并默认值，输出**单一的生效配置对象**，传入 `createStudioServer({ config })`，各服务从它取值。
  2. 执行层：`effectiveMaxRows = min(api.limits.maxRows ?? config.limits.defaultMaxRows, config.limits.maxMaxRows)`，timeout 同理；propose 时若定义超过上限 → 校验失败（`SQLAPI_DEFINITION_INVALID`，指出字段路径）。debug 端点的 100 / 5000 也改读配置。
  3. CORS：`/svc/**` 按 `cors.enabled` + `cors.allowedOrigins` 返回；默认关闭。
  4. 保留策略：启动时和每 24h 执行一次 `purgeInvocations(olderThanDays)` / `purgeAudit(...)`，并写一条审计事件；记录最近一次清理时间。
  5. `/manage/settings` 返回 `config` 的生效值（脱敏），并附 `source: "file" | "default"`。
- **验收测试**：把 `maxMaxRows` 配成 50，propose 一个 `maxRows:1000` 的定义 → 400；已激活旧 release 执行时返回行数被截断到 50 且 `truncated:true`；配置 `retention.invocationsDays:0.0001` 并等待清理 → 旧记录被删除；`/manage/settings` 值与配置一致；未知配置键启动失败。

### N8 SQLite 没有迁移机制，也没有启用 WAL
- **位置**：`createSqliteStore`（只有 `CREATE TABLE IF NOT EXISTS`）；ADR-0025 写"write operations are serialized by SQLite's WAL mode"
- **问题**：升级后表结构变化无法迁移（`IF NOT EXISTS` 不会改表）；未执行 `PRAGMA journal_mode=WAL`、`busy_timeout`、`foreign_keys`；没有 `user_version`；`releases` 表无不可变约束（可 UPDATE）；`server bootstrap` 与运行中的 `server start` 同时打开同一文件时会遇到锁。
- **修复**：`PRAGMA user_version` + 有序迁移数组（`migrations[n]`），启动时检查：库版本 > 代码版本则拒绝启动；设置 `journal_mode=WAL; busy_timeout=5000; foreign_keys=ON`；为 `releases` 增加 `BEFORE UPDATE` 触发器（只允许更新 `data` 之外的审计列，或直接禁止）；`/readyz` 检查迁移版本。
- **验收测试**：旧版本 schema 的库文件启动后被迁移；`PRAGMA journal_mode` 返回 `wal`；对 `releases` 执行 UPDATE 定义字段失败。

### N9 生产代码依赖 `tests/` 目录
- **位置**：`datasource/index.js` `ensureMockAdapter()` 里 `require("../../../tests/helpers/mock-datasource")`；`seedMockTable / getMockTable` 仍在生产对象上
- **问题**：打包/发布时 `tests/` 通常不在包内；生产对象上暴露测试用的 seed 方法；`mockDatabases` 选项会在生产里悄悄切换到 mock。
- **修复**：删除 `ensureMockAdapter`、`seedMockTable`、`getMockTable`、`mockDatabases` 选项；测试通过 `createStudioServer({ datasourceAdapters: { postgresql: createMockPgAdapter() } })` 注入，并从 helper 对象上 seed。
- **验收测试**：`grep -R "tests/" src/` 无结果（加一个测试断言）。

### N10 PG 集成测试仍是 skipped
- 已有 `docker-compose.test.yml`，但本轮仍被跳过。要求：`npm run test:integration` 在存在 `DATAAPI_TEST_PG_URL` 时运行；CI 里**不允许 skip**（缺环境变量直接失败）；README 写清运行方法。仍需覆盖：参数化注入字面量、`pg_sleep` 超时、写语句被只读事务拒绝、maxRows+1 截断、`options` 注入被忽略（N6）。

---

## 3. P1 —— 工作台（UI）割裂

### N11 同一个 `app.js` 在两种服务里各缺一半接口
- **位置**：[`app.js`](../../app.js) `Store.api("/…")`（本地 `/api/*`）与 `Store.manageApi("/…")`（`/manage/*`）
- **问题**：
  - 本地 `dataapi serve` 只有 `/api/*`，**没有 `/manage/*`** → "设置"页在本地是空的（所有请求被 `.catch(() => [])` 吞掉，看起来像"没有数据"）。
  - Studio Server 托管同一个 `app.js`，但只有 `/manage/*`，**没有 `/api/*`**（`/api/session`、`/api/apis`…）→ 工作台主页面（Workbench / API 编辑）在服务器模式下加载失败。
  - 因此"模式徽标 服务器·已验证"依赖 `/api/session`，在 Studio Server 上根本拿不到。
  - 所有请求用 `.catch(() => [])` 吞错误：401/403/500 全部显示成空列表，管理员无法区分"无数据"和"无权限"。
  - Author token 存 `localStorage`（XSS 可读取；至少应在设置页提示，生产建议改为内存 + 短期 token 或 httpOnly 会话）。
- **修复**：
  1. 启动时探测：`GET /manage/whoami`（Studio Server）或 `GET /api/session`（本地）决定模式；Studio Server 增加 `GET /manage/whoami` 返回 `{id, roles, team}`；本地模式隐藏"设置"中服务器相关标签，显示"连接到 Studio Server"入口（输入 server URL + token，后续 `manageApi` 指向该 URL；此时需要服务器对该 origin 允许 CORS 的**受限**配置，或由本地 `serve` 做代理——二选一，写入 ADR）。
  2. 服务器模式的工作台数据全部来自 `/manage/*`（apis、candidates、review inbox）；不再调用 `/api/*`。
  3. 错误处理：区分 401（提示重新登录）/ 403（显示"无权限"）/ 5xx（显示错误与 traceId），不吞错误。
  4. 未登录时展示登录卡片，而不是空页面。
- **验收测试（Playwright）**：①对 Studio Server 打开页面 → 要求输入 token；developer 登录后只见本团队 API；②platform-admin 看到"设置"全部标签；③developer 打开设置 → 显示"无权限"而非空表；④本地 `serve` 模式无服务器标签，不发出 `/manage/*` 请求（用 request 监听断言）。

---

## 4. P1/P2 —— 其他

| # | 问题 | 修复 |
|---|---|---|
| O1 | `PATCH /manage/accounts/:id` 的 `patch` 直接传给 store（可改 `id`）；可把**最后一个** platform-admin 降权/停用，造成锁死；操作者可以降低自己的权限 | 白名单字段 `{name, roles, team, status}`；保护"至少保留一个 active platform-admin"；停用账号时同时吊销其 token 并写审计 |
| O2 | 审计 `details` 里直接写 `patch`（账号 patch、数据源 patch 可能含 `connection.password`）；`maskSensitive` 只做一层浅拷贝，嵌套对象（`connection.password`）不会被脱敏 | 递归脱敏（key 匹配 `/pass|secret|token|key|connection/i`）；审计里数据源只记录变更的字段名 |
| O3 | `recordAudit` 失败只 `console.error`，吞掉异常：**管理操作成功但无审计** | 管理写操作与审计应在同一事务/同一次 store 调用中；审计写失败 → 操作失败（5xx）或至少标记并告警 |
| O4 | 审计缺口：`datasource.test`、`/manage/apis/:id/debug`（有 invocation 但无 audit）、`bootstrap`、`login failure`（认证失败）、`account.disable` | 补齐；认证失败按 IP/prefix 限流并记录安全日志（不含 token） |
| O5 | `/readyz` 返回 `err.message`（可泄露内部路径）；`/healthz` `/readyz` 无需认证——可接受，但不应返回详情 | 只返回 `{ready:false}`，详情写日志 |
| O6 | `server start` 启动流程：先创建 store、执行 bootstrap 并**把 token 打印到 stdout**（会进入日志采集），然后才在 `createStudioServer` 里校验密钥 | 先 `validateServerSecrets()`；token 只输出到 stderr 的一次性提示，并提示"存入密码管理器"；提供 `--token-file <path>`（权限 0600）选项 |
| O7 | 监听非回环地址时没有 TLS，也没有警告；`listen.host: 0.0.0.0` 会在明文 HTTP 上传输 token | 非回环地址且未配置 TLS（或 `trustProxy`/`behindTls: true` 声明）时拒绝启动，或强制要求 `--allow-insecure-http` |
| O8 | dev 旁路用 `req.socket.remoteAddress` 判断回环：服务器位于本机反向代理之后时，所有请求都"来自回环" | dev 旁路同时要求 `Host` 为回环地址，且启动日志持续警告；生产检测到反向代理头（`X-Forwarded-For`）时忽略旁路 |
| O9 | `/manage/settings` 返回的 `storeType: store.db ? "sqlite":"memory"` 依赖内部属性 | 由 store 暴露 `store.kind` |
| O10 | MCP：`protocolVersion` 仍是 `2024-11-05`；无 `tools/list_changed`、无会话；通知吞掉异常 | 同第一轮 M1–M7；若暂不做 SSE，文档只声称 "JSON-RPC over HTTP POST" |
| O11 | SQL 分析里的 `SELECT_INTO_REGEX` / `SIDE_EFFECT_FN_REGEX` 仍对**原文**匹配 | 先用 tokenizer 剔除字符串字面量与注释，再匹配；补"字面量里含 `dblink(`/`INTO` 不误报"的测试 |
| O12 | `rateLimiter` 在内存中，按 binding；重启清零；多实例不共享 | 文档注明单进程限制（ADR-0025 已声明单进程）；不要在设置页宣称分布式限流 |
| O13 | `GET /manage/bindings` 的 `store.bindings.list(query)` 直接把 query 传给 store | 白名单过滤键（`consumerId`、`apiId`、`environment`） |

---

## 5. 建议修复顺序

```mermaid
flowchart LR
  A["1 N1 N2 N3 权限类"] --> B["2 N5 N6 数据源安全"]
  B --> C["3 N7 配置真正生效 + 执行层上限"]
  C --> D["4 N8 迁移+WAL"]
  D --> E["5 N9 N10 移除 tests 依赖 + PG 集成测试必跑"]
  E --> F["6 O1-O4 O6-O8 账号/审计/启动加固"]
  F --> G["7 N11 工作台模式探测与登录/错误处理"]
  G --> H["8 O10 O11 MCP 与 SQL 分析收尾"]
```

## 6. 新增必须通过的测试清单

1. developer 吊销他人 / admin 的 token → 403。
2. 降权后旧 token 立即失去高权限；停用账号后所有 token 401。
3. 账号 `al` 看不到 owner=`alice` 的 API / candidates / invocations。
4. 非法 API id 被拒绝；创建 API 有审计。
5. 数据源 `PATCH {name}` 后连接信息仍在；`PATCH {status/dialect/id}` 不生效。
6. `connectionString` 带 `?host=` / `?options=`、`connection.options` → 拒绝；白名单为空（非 dev）→ 拒绝注册。
7. 数据源测试连接错误不含驱动原文。
8. 配置 `maxMaxRows` 后，propose 超限被拒；执行结果被服务端截断。
9. `cors.enabled=false` 时 `/svc/**` 不返回 CORS 头。
10. 保留策略清理任务删除过期 invocation / audit 并写审计。
11. `/manage/settings` 与配置文件一致；未知配置键启动失败。
12. SQLite：旧 schema 迁移、WAL 生效、`user_version` 高于代码版本时拒绝启动、release 定义不可 UPDATE。
13. `grep -R "tests/" src/` 为空。
14. 无法降权/停用最后一个 platform-admin；审计中无 `connection.password`。
15. 审计写入失败时管理操作不会"静默成功"。
16. 非回环监听且无 TLS 声明 → 启动失败。
17. Playwright：服务器模式登录、团队隔离、403 显示"无权限"、本地模式不请求 `/manage/*`。
