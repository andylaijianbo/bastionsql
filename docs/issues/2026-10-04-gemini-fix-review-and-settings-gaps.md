# Gemini 修复后复审（第二轮）+ 系统设置缺口分析

**日期**：2026-10-04
**对象**：提交 `4a80fb5`（fix review）、`7287bfc`、`f9caf82`（skills）
**前置**：[第一轮审查](2026-10-03-gemini-mvp-review.md)
**测试现状**：`npm run test:unit` → 150 个，149 通过，0 失败，1 跳过（`tests/integration/pg.test.js`，没有 PG 环境）。

> [!IMPORTANT]
> **给执行者（Gemini）的规则（沿用）**
> - 验收测试没通过就不要写"完成 / Verified"。
> - 不得编造人员、数字、业务流程。
> - 每修一项补一个修复前会失败的回归测试。
> - 行号为近似值，以函数名为准。

---

## 0. 结论

第一轮的大部分问题**确实修了**，方向对：

| 第一轮项 | 状态 |
|---|---|
| P0-1 无 token 默认 admin | ✅ 已改为 401；dev 旁路需 `DATAAPI_DEV_INSECURE=1` 且来自回环地址 |
| P0-2 请求体冒充身份 | ✅ 身份只取自 token |
| P0-3 管理接口角色鉴权 | ⚠️ 加了 `checkRole`，但有缺口（见 A1–A4） |
| P0-4 CORS | ✅ `/manage` 不返回 CORS 头 |
| P0-6 持久化 | ⚠️ 新增 `store/sqlite.js`（`node:sqlite`），但**没接入服务器启动**（见 B1） |
| P0-7 CLI 连服务器 | ✅ `propose/approve/activate/rollback/candidate` 走 HTTP；⚠️ 仍没有启动服务器的命令 |
| P0-8 证据文档 | ✅ 已降级为 Draft，标注 Mock 与 TBD |
| 审批按规则累计、HTTP 路径参数、binding 校验、body 限制、debug 端点、吊销端点、严格 UUID、契约检查、binding 过期、SQL 副作用函数/SELECT INTO/outputColumnsResolved | ✅ 已有实现 |

**但是**：
1. **真实执行依然没有成为默认路径**：生产代码里仍内置 mock 数据与硬编码数据源（见 C1），PG 集成测试被跳过，所以"真实 PostgreSQL 执行"还没有被证明。
2. 新增了一批**新问题**（鉴权范围、debug 端点越权、不安全的默认密钥，见 A/B/C）。
3. **系统设置/运维类功能基本是缺失的**（见第 4 节）：没有启动命令、没有首个管理员的引导、没有账号/token/数据源管理界面、工作台不能连服务器。你的判断是对的。

---

## 1. P0 —— 新发现的安全问题

### A1 `/manage/apis/:id/debug` 可对任意数据源执行任意 SQL
- **位置**：[`src/server/http/index.js`](../../src/server/http/index.js) `subAction === "debug"` 约 L332–349
- **问题**：`body.sql` 与 `body.dataSource` 由调用者任意指定，直接 `datasources.executeQuery`，**不做 SQL 静态分析、不做字段权限、不限定该 API 的数据源、不写审计**。任何 `developer-owner` 都可以读生产库任意表（绕过 Access Binding 与 Denied 字段），等于后门。
- **修复**：
  - Debug 只能运行 **该 API 当前候选/草稿定义**（由服务器取，而不是 body 传 sql），数据源取自该定义并要求已注册。
  - 先过 `analyzeSql`（只读、无 Blocked），并强制 `maxRows ≤ 100`、`timeoutMs ≤ 5000`（服务端上限）。
  - 结果按字段 `permission` 过滤，Denied 字段只返回 `omittedFields`（对应 `debug-run` skill："Denied fields error only when named with --field"）。
  - 每次调用写 Invocation（`channel: "debug"`，actor = 认证身份）。
  - 限定为该 API 所属团队的 owner（见 A2）。
- **验收测试**：developer 传 `body.sql="select * from users"` / 其他 `dataSource` → 400/403；对 Denied 字段的 debug 只返回省略；debug 调用出现在 invocations 中。

### A2 角色检查没有"团队/资源范围"
- **位置**：`checkRole` 及各 `/manage/apis/*` 路由
- **问题**：`developer-owner` 角色是全局的：任意 owner 可对**任何 API** propose / activate / rollback / debug。规格要求 owner 仅限自己团队的 API。非 platform 的 invocations 查询在**不带 `apiId` 过滤时返回全部**（见 `filter.apiId && ...` 只在带参数时才检查）。
- **修复**：
  - 新增 `authorizeApiAction(actor, api, action)`：`platform-admin` 全部；`api-admin` 全部或按配置；`developer-owner` 仅当 `api.ownerTeam === actor.team`。新 API 的首次 propose 由 actor.team 成为 ownerTeam。
  - invocations 非 platform 查询：强制附加 `apiId IN (ownedApiIds)`；无可见 API 返回空。
  - `GET /manage/apis`、`/manage/candidates` 同样按范围过滤。
- **验收测试**：team-b 的 owner 对 team-a 的 API propose/activate/rollback/debug/查 invocations 均 403 或空。

### A3 角色匹配用模糊字符串，且 platform 判断是 `includes("platform")`
- **位置**：`checkRole`（`ar.toLowerCase().replace(/[-_ ]/g,"")`）、invocations 里的 `r.toLowerCase().includes("platform")`
- **问题**：规范角色常量已经存在（[`src/kernel/roles.js`](../../src/kernel/roles.js)），却仍用模糊匹配；`includes("platform")` 会让任何名字含 "platform" 的角色获得全量权限。
- **修复**：精确比较 `actor.roles.includes(ROLES.X)`；`createAccount` 已校验 `VALID_ROLES`，保证数据库里只有规范值；删除所有 `includes("platform")` 之类的写法。
- **验收测试**：角色为 `"platform-viewer"`（构造一个通过存储层写入的）不能通过 platform 检查。

### A4 管理接口读取类路由无角色限制，写入类路由有"自带角色"漏洞
- `GET /manage/apis`、`/manage/apis/:id`、`/manage/candidates`、`/manage/candidates/:cid` 只要有任意 author token 即可读取（含完整 definition、SQL、审批记录）。
- `POST /manage/consumers` / `bindings` 等从 `body` 直接展开写库（`...body`），可注入 `id`、`revokedAt`、`approvedBy` 以外的内部字段（如 `createdAt`）。
- **修复**：读取路由也走范围授权（A2）；创建 binding/consumer/datasource 时**白名单字段**，不要 `...body`。
- **验收测试**：创建 binding 时在 body 里传 `revokedAt`/`approvedBy:"other"` 被忽略；不相关团队的 author 读取候选 → 403。

---

## 2. P0 —— 存储与密钥的安全默认值

### B1 服务器默认仍是内存 Store，SQLite 没有接线
- **位置**：[`src/server/index.js`](../../src/server/index.js) `options.store || createMemoryStore()`
- **问题**：`createSqliteStore(dbPath)` 存在，但创建服务器时没有任何配置来选择它，也没有启动命令（见第 4 节）。"重启后仍在"只被 `sqlite-store.test.js` 在存储层测过，端到端没有。
- **修复**：`createStudioServer` 从配置（见第 4 节 S1）读取 `store: { type: "sqlite", path: "..." }`，默认 sqlite 文件；`memory` 仅在 `NODE_ENV=test` 或显式 `--ephemeral` 时允许，启动时打印警告。
- **说明（ADR 同步）**：规格中默认是 PostgreSQL Store。若决定以 SQLite 作为单机/试点默认，需要**新增 ADR 修订**说明取舍（单进程、单写、迁移路径到 PG），并保持 Store 接口不变。`node:sqlite` 在 Node 的稳定性要在 `package.json` 里用 `engines` 固定版本并在启动时检测。
- **验收测试**：起服务器（sqlite 文件）→ propose/approve/activate/建 binding → 关闭 → 同文件重开 → `/svc/...` 调用成功、invocation 仍在。

### B2 `NODE_ENV` 未设置时使用公开的默认密钥
- **位置**：[`src/server/store/crypto.js`](../../src/server/store/crypto.js) L9；`src/server/execution/index.js` L9
- **问题**：条件是 `DEV_INSECURE==="1" || NODE_ENV==="test" || !NODE_ENV`。**生产环境忘设 `NODE_ENV` 就静默使用写死在源码里的密钥**，数据源密码等于没加密，参数 HMAC 可被伪造。
- **修复**：仅在 `DATAAPI_DEV_INSECURE=1` 或 `NODE_ENV=test` 时允许默认密钥；`!NODE_ENV` 不算。服务器启动即检查（fail fast），而不是等到第一次加密时才抛。
- **验收测试**：清空 `NODE_ENV` 与密钥，`createStudioServer()` 抛错并说明需要哪些环境变量。

---

## 3. P1 —— 执行层仍含 Mock（真实执行未证明）

### C1 生产代码里内置了 Mock 数据库，且优先于真实 PG
- **位置**：[`src/server/datasource/index.js`](../../src/server/datasource/index.js) L6–28、L136
- **问题**：
  - 模块内硬编码了 `ACC-CH-801 / TAX-US-991823` 等假数据，并把数据源 id `"default"`、`"PostgreSQL Payments"`、`"pg-billing-production"` **预置为 mock**。
  - 真实 PG 只在 `!mockDatabases.has(dsId) || DATAAPI_FORCE_REAL_PG==="1"` 时才走；因此叫 `default` 的真实数据源会被静默当成 mock，**返回假数据**。
  - `DATAAPI_TEST_PG_URL` 这个测试变量在生产路径里被当作连接回退。
  - `ds.simulateTimeout / simulateUnavailable / timeoutMs<5` 等测试开关留在生产代码里。
  - 写保护仍是行首正则（`WITH x AS (DELETE...)` 不会被它拦截；真实 PG 靠只读事务拦，但 mock 路径没有）。
- **修复**：
  - 把 mock 实现移到 `tests/helpers/mock-datasource.js`，通过 `createStudioServer({ datasourceAdapters: { postgresql: mockAdapter } })` 注入；生产默认只有 `pg` 适配器。
  - 删除预置 id、`DATAAPI_TEST_PG_URL` 回退、`simulate*` 与 `timeoutMs<5`。
  - 数据源注册时校验连接（`SELECT 1`，只读），失败则 `status:"unavailable"`；执行层对不可用的数据源返回 `SQLAPI_DATASOURCE_UNAVAILABLE`。
  - 对 `connection.host` 等做配置白名单（禁止未经批准的内网/元数据地址的开关，至少有 `allowedHosts` 设置，见第 4 节 S5）。
- **验收测试**：不注入 mock 时，数据源 id 为 `default` 且无真实连接 → `SQLAPI_DATASOURCE_UNAVAILABLE`，绝不返回假数据；PG 集成测试在 CI 里**必须运行**（提供 docker-compose / `DATAAPI_TEST_PG_URL` 说明），本地无 PG 时用 skip 但在 CI 中 `fail-if-skipped`。

### C2 PG 集成测试被跳过
- `tests/integration/pg.test.js` 本次 skipped。需要：`docker-compose.test.yml`（postgres:16）、`npm run test:integration` 脚本、README 说明；验收见 P0-5 的 4 项（注入字面量、`pg_sleep` 超时、只读事务拦截写、maxRows 截断）全部在真实 PG 上通过。

---

## 4. 系统设置 / 运维功能缺口（回答"设置功能是不是缺失"）

**是，基本缺失。** 目前系统只能在测试里"程序化地"拼出来，管理员无法真正部署和运营它。逐项列出：

| # | 缺失项 | 现状 | 建议（MVP 范围内） |
|---|---|---|---|
| **S1** | **服务器启动与配置** | `bin.js` 只有本地 `serve`；`createStudioServer` 只能被代码调用；没有配置文件，配置散落在环境变量；没有健康检查 | 新增 `dataapi server start --config studio-server.yaml`；配置含 `listen`、`store`、`secrets`（env 引用）、`cors`、`limits`、`retention`；`GET /healthz`、`/readyz`（检查 store 与迁移）；启动时打印生效配置（脱敏）与不安全模式警告 |
| **S2** | **首个管理员引导（bootstrap）** | `createAccount/issueAuthorToken` 仅是服务函数，没有 CLI 或 HTTP 入口——真实部署里**没人能拿到第一个 platform-admin token** | `dataapi server bootstrap --admin <id>`：仅在 store 为空时可用，直接写库并打印一次性 token；或首次启动读取 `DATAAPI_BOOTSTRAP_ADMIN`。此后不再可用 |
| **S3** | **账号 / 团队 / 角色管理** | 无端点、无页面；角色在代码里固定；无禁用账号 | `/manage/accounts`（platform-admin）：创建、改角色/团队、停用；停用立即使其所有 token 失效 |
| **S4** | **Author token 管理** | `issueAuthorToken`/`revokeAuthorToken` 无端点；token 无列表、无最后使用时间、默认永不过期 | `/manage/tokens`：签发（默认 TTL 如 30 天，上限可配）、列表（只显示前缀）、吊销；记录 `lastUsedAt` |
| **S5** | **数据源管理** | 仅 `GET/POST /manage/datasources`；不能修改、删除、测试连接、轮换凭据；无 UI；无主机白名单 | `PATCH/DELETE`、`POST /:id/test`、凭据轮换（write-only）；`allowedHosts` 设置；删除前检查是否被 active release 引用；工作台里"数据源"设置页 |
| **S6** | **治理策略设置** | 风险规则 R1–R6、审批角色、限流默认值、maxRows/timeout 上限都在代码里写死 | 平台设置项：默认/最大 `maxRows`、`timeoutMs`、默认限流、token TTL、invocation 保留天数；风险规则的**阈值**可读（只读展示即可，规则变更仍走代码+ADR，符合 ADR-0024 "只展示已强制的状态"） |
| **S7** | **环境（dev/test/prod）** | `environment: "prod"` 在 http 层写死 | 至少在 binding 与 release 上保留 `environment` 概念并可配置；MVP 可以只开放 `prod`，但配置里要显式声明 |
| **S8** | **管理操作审计** | Invocation 记录只覆盖消费调用；创建 binding、签发凭据、注册数据源、吊销、bootstrap 无审计 | 通用 `audit_events` 表：`actor、action、target、before/after 摘要、traceId`；`GET /manage/audit`（platform-admin） |
| **S9** | **数据保留与备份** | Invocation 无限增长；无备份说明 | 保留策略 + 定期清理任务；README 说明 sqlite 备份与恢复 |
| **S10** | **工作台服务器模式 / 设置页** | 第一轮 W1 **未处理**：`app.js` 本轮没有改动；服务器托管的页面仍调用本地 `/api/*`，连不上 Studio Server；没有"设置/系统"页 | 实现服务器模式（登录 token、`/manage/*`）；新增"设置"分区：账号与角色、Token、数据源、Consumers & Bindings、调用记录、审计、系统状态（只读展示 S6 的生效值）。治理页仅展示服务器真正强制的项（ADR-0024） |

**优先级**：S1、S2 是"能否真正跑起来"的前提（必须先做）；S3–S5、S8 是上线前必需；S6、S9 次之；S10 与前面并行，但依赖 S1–S5 的端点。

---

## 5. P1/P2 —— 其他仍未解决的项（第一轮遗留）

| # | 问题 | 修复 |
|---|---|---|
| R1 | **MCP**（[`src/server/mcp/index.js`](../../src/server/mcp/index.js)）本轮基本未改：`protocolVersion` 仍为 `2024-11-05`；通知（`notifications/initialized`）仍返回 `-32601`；无会话/SSE、无 `tools/list_changed`；`/mcp` 在无 token 时仍抛 HTTP 错误而非规范的 401 + `WWW-Authenticate` | 按第一轮 M1–M7 处理；若暂不实现 Streamable 的 SSE，则文档与证据文档里只称"JSON-RPC over HTTP POST"，并开 issue。通知必须 HTTP 202 无响应体 |
| R2 | 技能文件 `publish-review` 仍写"If this session continues from `author-sql-api`, keep the existing lock"，并列出 agent 可执行的 `approve`/`activate` 命令 | 改为：agent 只执行到 `propose`，随后停止并交给人工审核；明确**禁止** agent 调用 `approve`/`activate`/`rollback`；`scripts/e2e-verify-skills.js` 的断言同步更新 |
| R3 | `SQL` 分析仍是**正则**识别（`SELECT_INTO_REGEX`、`SIDE_EFFECT_FN_REGEX` 作用于原文，会被字符串字面量/注释误触发，如 `WHERE note = 'dblink(x)'`）；方言与占位符 tokenizer 需确认已跳过字符串/注释 | 在 tokenizer 去掉字面量/注释后的文本上跑这些正则；增加"字面量里含 `nextval(`/`INTO`/`:x` 不误报"的测试 |
| R4 | `publication.approve` 判断 `a.reviewer !== candidate.proposedBy`（字符串/对象比较需确认类型一致）；`rollback` 的批准与风险是否按 `release.definition` 评估需要测试覆盖 | 补测试：rollback 到引入新敏感字段的旧 release → `SQLAPI_PUBLISH_NEEDS_APPROVAL` |
| R5 | `execution` 的 enum 比较 `paramDef.enum.includes(compareVal) \|\| ...map(String).includes(String(val))` 过宽（`1` 与 `"1"` 互通） | 先按声明类型转换，再严格比较 |
| R6 | `pattern` 的 ReDoS 防护只用 `/(\+|\*)\s*(\+|\*)/` 检测，极易绕过 | propose 时用 `safe-regex2` 之类校验，运行时限制输入长度（如 ≤ 256） |
| R7 | `/manage/consumers/:id/revoke` 等使用 `store.*.update` 直接写库，没有审计与存在性检查（不存在的 id 也返回 `revoked:true`） | 先 get，不存在 404；写审计（S8） |
| R8 | 本地 Kernel 流程：`approve/publish` 命令输出应标注"local, unverified"；`rollback --restore-draft` 已有 flag 解析，需确认实现与测试 | 补测试并在输出里标注 |
| R9 | 1 个跳过的测试 / 重复的 `docs/issues` 要求 | CI 策略：跳过必须显式列出原因；PG 测试在 CI 为必选 |

---

## 6. 建议修复顺序

```mermaid
flowchart LR
  A["1 A1-A4 鉴权范围/debug 越权"] --> B["2 B2 默认密钥 fail-fast"]
  B --> C["3 C1-C2 移除生产 mock + PG 集成测试"]
  C --> D["4 S1+S2 启动命令/配置/bootstrap"]
  D --> E["5 B1 接线 SQLite（或 PG）+ 重启测试"]
  E --> F["6 S3-S5 账号/Token/数据源管理端点"]
  F --> G["7 S8 管理审计 + S6/S9"]
  G --> H["8 R1 MCP + R2 skills + R3-R7"]
  H --> I["9 S10 工作台服务器模式 + 设置页"]
```

## 7. 新增必须通过的测试清单

1. 无 `NODE_ENV`、无密钥启动 → 抛错；不存在默认密钥回退。
2. 数据源 id=`default` 未真实配置 → `SQLAPI_DATASOURCE_UNAVAILABLE`，无假数据。
3. developer 在 debug 中传 `sql`/`dataSource` → 被拒；debug 走字段权限并写审计。
4. 跨团队 owner 对他队 API 的 propose/activate/rollback/debug/invocations → 403/空。
5. 角色名含 "platform" 的非规范角色不能获得 platform 权限。
6. 创建 binding/consumer 时 body 中的内部字段被忽略。
7. `dataapi server bootstrap` 只在空库可用；二次执行失败。
8. 账号停用后其 token 立即 401。
9. token 过期 / 吊销 → 401；`lastUsedAt` 更新。
10. 数据源：改/删/测试连接/轮换凭据；被 active release 引用时拒绝删除。
11. 所有管理写操作产生 `audit_events`，且不含 token / 密码明文。
12. 重启（sqlite 文件）后 release / binding / invocation / audit 仍在。
13. `/healthz`、`/readyz` 可用，store 未迁移时 `/readyz` 失败。
14. 字面量/注释中的 `INTO`、`nextval(`、`:x` 不误判。
15. MCP：`notifications/initialized` → 202 无响应体；无 token → 401。
16. 工作台服务器模式：用 author token 登录后可见审核收件箱、bindings、调用记录，且无法看到本团队之外的 API（Playwright）。
