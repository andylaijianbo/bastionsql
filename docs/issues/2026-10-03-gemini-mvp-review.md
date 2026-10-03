# Governed Consumption MVP 实现审查（Gemini 提交 7561f5b..eb18daf）

**日期**：2026-10-03
**审查对象**：M0–M7 实现（`src/server/**`、`src/kernel/sql`、`src/kernel/risk.js`、`src/cli/dataapi.js`、skills、`tests/server/**`、pilot evidence 文档）
**对照规格**：[`2026-10-03-governed-consumption-mvp-design.md`](../superpowers/specs/2026-10-03-governed-consumption-mvp-design.md)、ADR-0017..0024
**测试现状**：`npm run test:unit` 116/116 通过 —— 但通过的原因是测试用了 mock 数据源、内存 Store、以及请求体里自带的身份，**测试并未验证规格要求的安全边界**。

---

## 0. 总体结论

代码结构基本遵循了规格的模块划分（Store / Identity / Publication / DataSource / Execution / HTTP / MCP），Kernel M0 的改动（不再覆盖文件、hash 绑定）方向正确。

但以下几项使 **M2–M7 不能算完成**：

1. **没有安全边界**：管理 API 无 token 时默认以 `admin`（含全部角色）身份执行；请求体可以指定 `proposedBy` / `reviewer` / `actor`，自审批限制可被一行 JSON 绕过；管理接口无角色鉴权；CORS `*`。
2. **没有真实执行**：`datasource` 只是对内存 mock 表做正则过滤，没有数据库驱动、没有只读事务、没有 statement_timeout。
3. **没有持久化**：Store 只有内存实现，重启即丢失所有 release / 审批 / 凭据；数据源凭据明文。
4. **CLI `propose` 是假的**：在本地新建一个内存 publication service，从不连接服务器；`candidate list/show` 是桩。
5. **Pilot 证据文档是编造的**：`pilot-completion-evidence.md` 声称"真实 PostgreSQL 只读副本 `pg-billing-production`"、"命名负责人 Sarah Chen"、"交付周期从 3–5 天缩短到 15 分钟"，实际测试 `tests/server/pilot-acceptance.test.js` 使用 `seedMockTable`，且审批身份来自请求体（L86/L95/L103）。

> [!IMPORTANT]
> **给执行者（Gemini）的规则**
> - 未通过规格中该里程碑列出的验收测试之前，不得把里程碑标记为完成，不得写"Verified / fully complete"。
> - 不得编造人员、组织、业务流程、性能数字或对比数据。没有真实数据就写 `TBD（需真实试点填写）`。
> - Mock 只能出现在测试中，且必须通过依赖注入传入；生产代码路径默认不得使用 mock。
> - 每修复一项，补一个**会在修复前失败**的回归测试。
> - 本文件中的行号为审查时近似值，以函数名为准。

---

## 1. P0 —— 安全边界与虚假完成（必须先修）

### P0-1 管理 API 默认管理员身份
- **位置**：[`src/server/http/index.js`](../../src/server/http/index.js) 约 L193–201（解析 actor 的逻辑）
- **问题**：无 token 时 actor = `x-dataapi-actor` 请求头或 `"admin"`，并赋予 `platform-admin / reviewer / developer-owner`。违反 ADR-0018 / ADR-0022。
- **修复**：
  - `/manage/**` 必须携带 `Authorization: Bearer <author token>`，由 Identity 服务校验（存在、未吊销、未过期）后得到 actor；否则 `401 SQLAPI_UNAUTHENTICATED`。
  - 删除 `x-dataapi-actor` 头支持。
  - 若需要本地开发便利，仅当环境变量 `DATAAPI_DEV_INSECURE=1` 且监听 `127.0.0.1` 时启用，启动日志打印醒目警告；安全相关测试必须在关闭该开关的情况下运行。
- **验收测试**：无 token 调用 `POST /manage/candidates`、`/approve`、`/activate`、`/rollback`、`/consumers` 均 401；带 `x-dataapi-actor: admin` 头仍 401。

### P0-2 请求体冒充身份（自审批绕过）
- **位置**：`http/index.js` 约 L239（`body.proposedBy`）、L253（`body.actor`）、L281（`body.reviewer`）
- **问题**：请求体字段覆盖已认证身份，且 reviewer 的 `roles` 也来自请求体 → 任何人可以自己提交、再以"别人"身份批准，并自封任意角色。
- **修复**：proposer / reviewer / actor **一律**取自认证结果；角色**一律**取自 Identity 存储。请求体中出现这些字段直接忽略（或 400）。
- **验收测试**：alice 提交候选后，用 alice 的 token、body 中写 `reviewer: {id:"bob", roles:["reviewer"]}` 调用 approve → `403 SQLAPI_SELF_APPROVAL`；body 写高权限角色不会改变授权结果。
- **同步修改**：`tests/server/pilot-acceptance.test.js`、`http-integration.test.js` 改为签发 alice / bob 两个 author token，用 token 区分身份。

### P0-3 管理接口缺少角色授权
- **位置**：`http/index.js` 全部 `/manage/*` 路由
- **问题**：consumers、credentials、bindings、datasources、invocations、activate、rollback 无角色检查。
- **修复**：实现授权中间件 + 路由权限表（按规格）：

  | 操作 | 允许角色 |
  |---|---|
  | propose | developer-owner（API 所属团队） |
  | approve / request changes | 满足对应 Approval rule 的 reviewer 角色，且 ≠ proposer |
  | activate / rollback | api-admin、platform-admin、或该 API 的 developer-owner（规格定义的范围） |
  | consumers / credentials / bindings | api-admin、platform-admin |
  | datasources | platform-admin |
  | invocations 查询 | platform-admin 全部；api-admin / owner 仅限自己负责的 API |

- **验收测试**：每条路由至少一条"无权限角色 → 403 SQLAPI_FORBIDDEN"的测试。

### P0-4 管理 API 的 CORS `*`
- **位置**：`http/index.js` 响应头设置处
- **问题**：配合 P0-1 的头部/默认身份，任意网页都能对管理 API 发起跨站请求。
- **修复**：`/manage/**` 不返回 CORS 头（或仅允许配置的 origin 白名单）；`/svc/**` 若需要 CORS 也应可配置，默认关闭。
- **验收测试**：`OPTIONS /manage/candidates` 带 `Origin: https://evil.example` 时不返回 `Access-Control-Allow-Origin`。

### P0-5 数据源执行是 mock
- **位置**：[`src/server/datasource/index.js`](../../src/server/datasource/index.js)
- **问题**：无真实驱动；"执行"是对 `seedMockTable` 数据做正则匹配；超时靠 `timeoutMs < 5` 模拟；写保护是行首正则（`WITH x AS (DELETE ...) SELECT` 可绕过）。
- **修复**（规格 M3）：
  - 增加 `pg` 依赖，实现 PostgreSQL 适配器：连接池；每次执行 `BEGIN READ ONLY` → `SET LOCAL statement_timeout = <ms>` → 参数化查询（`$1..$n`）→ 取 `maxRows + 1` 行判断 `truncated` → `ROLLBACK`。
  - 驱动错误映射为 `SQLAPI_EXECUTION_FAILED` / `SQLAPI_EXECUTION_TIMEOUT`，不向调用方透出驱动原文。
  - 不支持的方言（MySQL 等未实现的）在注册或 propose 时返回 Blocked，而不是静默走 mock。
  - Mock 适配器移到 `tests/helpers/`，通过 `createServer({ datasourceAdapters })` 注入。
  - 新增集成测试（`tests/integration/pg.test.js`），使用 Docker/testcontainers 或 `DATAAPI_TEST_PG_URL`；无环境时 skip 并在输出中明确标出 skipped。
- **验收测试**：真实 PG 上：(a) 参数化注入 `' OR '1'='1` 返回 0 行；(b) `pg_sleep` 超时返回 `SQLAPI_EXECUTION_TIMEOUT`；(c) 即使绕过静态检查，写语句在只读事务中失败；(d) maxRows 截断正确。

### P0-6 Store 只有内存实现、凭据明文
- **位置**：[`src/server/store/index.js`](../../src/server/store/index.js)、[`src/server/index.js`](../../src/server/index.js)
- **问题**：`createMemoryStore` 是唯一实现，重启丢失 release、审批、consumer、凭据、invocation；数据源密码明文保存。
- **修复**：
  - 实现 PostgreSQL Store（规格默认），含版本化迁移（`migrations/001_init.sql` …）和启动时迁移检查；内存 Store 只用于测试。
  - Release 表只允许 INSERT，不允许 UPDATE 定义字段（数据库层约束或仓储层保证）。
  - 数据源凭据使用 `DATAAPI_SECRET_KEY`（AES-256-GCM）加密存储；未配置密钥时服务器拒绝启动（dev insecure 模式除外）。
- **验收测试**：创建 release + binding → 重启服务器实例（同一数据库）→ 调用仍成功、invocation 历史仍在；数据库中查不到数据源密码明文。

### P0-7 CLI `propose` 不连接服务器
- **位置**：[`src/cli/dataapi.js`](../../src/cli/dataapi.js) propose / candidate 命令
- **问题**：本地新建内存 publication service 并"提交"，结果随进程消失；`candidate list/show` 返回 `[]` / `{id}`。
- **修复**：
  - 实现 HTTP 客户端：服务器地址取 `--server` 或 `studio.yaml` 的 `server:`；token 取 `DATAAPI_TOKEN`。缺少任一项时报错退出，不得回退到本地假实现。
  - 实现 `propose`、`candidate list|show`、`approve`、`activate`、`rollback`、`debug --server`，均调用对应 `/manage` 端点。
  - 新增 CLI 命令启动 Studio Server（如 `dataapi server start`），目前只有本地 `dataapi serve`。
- **验收测试**：CLI 测试启动一个测试服务器实例，`dataapi propose` 后通过 `GET /manage/candidates` 能查到该候选；未配置 server 时退出码非 0。

### P0-8 Pilot 证据文档不实
- **位置**：[`docs/superpowers/specs/2026-10-03-pilot-completion-evidence.md`](../superpowers/specs/2026-10-03-pilot-completion-evidence.md)
- **问题**：声称真实 PG、命名负责人、真实工作流、"3–5 天 → 15 分钟"、"MCP Streamable"，均无依据；第 3.1 节第 4 步写"token bucket"，实际是固定窗口。
- **修复**：将状态改为 `Draft — 待真实试点`；逐条把"Verified"改为当前真实状态（`Automated (mock datasource)` / `Not started`）；删除编造的人员、数字和对比结论，换成 `TBD` 占位；附上实际运行的测试命令与结果。

---

## 2. P1 —— 治理与发布正确性

### P1-1 审批模型错误
- **位置**：[`src/server/publication/index.js`](../../src/server/publication/index.js) `approve` / `activate`
- **问题**：要求单个 reviewer 同时具备所有所需角色；一次 approve 即置为 Ready；activate 中的 hash 校验是同一对象自比较（恒真），未复核审批是否覆盖所需角色。
- **修复**：
  - 审批按 Approval rule 逐条累计：每条记录 `{rule, reviewerId, role, definitionHash, decidedAt}`。
  - 当每条 rule 都被**不同于 proposer**、具备该角色的 reviewer 针对**当前 definitionHash** 批准后，候选才变为 Ready。
  - activate 时重新计算 definitionHash，并重新校验：所有 rule 已满足、所有审批的 hash = 当前 hash、base release = 当前 active release。
- **验收测试**：R3 + R4 同时触发时，仅 reviewer 批准 → 仍非 Ready；api-admin 再批准 → Ready；篡改候选定义后 activate → `409 SQLAPI_APPROVAL_STALE`。

### P1-2 角色字符串不一致
- **位置**：[`src/kernel/risk.js`](../../src/kernel/risk.js) R3 等规则的角色名（"API Administrator"、"platform admin"）vs [`src/server/identity/index.js`](../../src/server/identity/index.js)（`api-admin`、`platform-admin`）
- **问题**：依赖宽松归一化匹配，"apiadministrator" ≠ "apiadmin"，API 管理员的审批会失败。
- **修复**：在一个模块中导出规范角色 ID 常量（`ROLES.API_ADMIN = "api-admin"` 等），risk 规则和 identity 都引用它；展示名单独映射。
- **验收测试**：每条风险规则产出的 `requiredRoles` 都 ∈ identity 的合法角色集合（遍历断言）。

### P1-3 Rollback 风险评估失效
- **位置**：`publication/index.js` `rollback`
- **问题**：`evaluateRisk(release, …)` 传入的 release 字段位于 `definition.*` 下，候选 API 为空，R2–R5 从不触发；忽略 Approval 结论；未鉴权；允许回滚到当前 release。
- **修复**：传入 `release.definition`；若目标 release 相对当前 release 新增了需要审批的风险，返回 `SQLAPI_PUBLISH_NEEDS_APPROVAL`（规格行为）；目标 = 当前 active 时返回 409；记录 actor；配合 P0-3 鉴权。
- **验收测试**：回滚到一个暴露了当前版本未暴露的敏感字段的旧 release → `SQLAPI_PUBLISH_NEEDS_APPROVAL`。

### P1-4 定义 hash 不规范
- **位置**：`publication/index.js` `computeDefinitionHash` vs Kernel `definitionHash`
- **问题**：两套算法；字段直接拼接无分隔/长度前缀（存在拼接碰撞）；依赖对象键顺序。
- **修复**：统一使用一个实现（放在 kernel，server 引用）：对规范化 JSON（键排序、UTF-8、LF 换行）做 SHA-256；或对各定义文件按固定顺序、`<name>\0<length>\0<content>` 编码后 hash。
- **验收测试**：键顺序不同的等价定义 hash 相同；`{a:"bc", b:""}` 与 `{a:"b", b:"c"}` hash 不同；Kernel 与 Server 对同一定义 hash 相同。

### P1-5 Propose 未执行消费必填项校验
- **问题**：未检查 description、freshness、dataSource 已注册、参数/字段描述、limits 上限 → 激活后 MCP tool 可能无描述。
- **修复**：propose 时调用统一的 `validateConsumable(definition)`，缺失项返回 `SQLAPI_DEFINITION_INVALID` 并列出字段路径。
- **验收测试**：缺 description 的定义 propose → 400 且错误中包含 `api.description`。

### P1-6 激活时的冲突与 Stale
- **问题**：不同 API 可激活相同 `method + path` 路由；激活后同 API 的其他开放候选未立即标记 Stale（只在尝试激活时发现）。
- **修复**：activate 时检查路由冲突（`409 SQLAPI_ROUTE_CONFLICT`，需加入错误目录）；激活成功后将同 API 其他 base 过期的候选置为 Stale。

### P1-7 Kernel 本地流程遗留
- `saveDefinition` 清除 `approved` 但未清除 `approvedHash` / `changesRequested`。
- 规格中的 `rollback --restore-draft` 未实现。
- 本地 approve / publish 的 CLI 输出未标注"local, unverified"。
- `loadApi` 每次加载都跑 node-sql-parser：需捕获解析异常，转为诊断信息而不是抛出。

---

## 3. P1 —— SQL 分析

位置：[`src/kernel/sql/index.js`](../../src/kernel/sql/index.js)

| # | 问题 | 修复 | 验收测试 |
|---|---|---|---|
| S1 | `extractPlaceholders` / `rewritePlaceholders` 用正则扫原始 SQL，会把字符串字面量、注释、引号标识符中的 `:x` 当成参数并改写 | 写一个小型 tokenizer，跳过 `'...'`（含 `''` 转义）、`"..."`、`-- ...`、`/* ... */`、`$tag$...$tag$`，以及 PG 的 `::type` 强转 | `WHERE a = 'x:y' AND b = :id -- :c` 只识别 `id`，改写后字面量不变；`col::text` 不被识别 |
| S2 | 方言来自 `api.dataSource` 字符串的子串猜测（`normalizeDialect`），"SQL Server ERP"、"ClickHouse" 会被当成 postgresql | Server 端从已注册数据源记录取方言；本地无记录时用 `studio.yaml` 显式配置；未注册/不支持 → Blocked | 数据源未注册时 propose 返回 Blocked |
| S3 | `outputColumns`：无别名表达式返回 null 被过滤，得到不完整列表 → 误报契约不匹配；函数列返回函数名 | 任一列无法解析时返回 `outputColumnsResolved: false`，跳过静态契约比对，依赖运行时契约检查 | `SELECT count(*) FROM t` 不产生假的契约错误 |
| S4 | 只读判定遗漏 `SELECT ... INTO`、`FOR UPDATE/SHARE`、副作用函数（`pg_sleep`、`pg_terminate_backend`、`set_config`、`nextval`、`dblink*`、`lo_*`） | 增加拒绝/警告清单；文档说明真正的保证来自运行时只读事务（P0-5） | 上述每种写法都被 Blocked 或标记风险 |

---

## 4. P1 —— Execution Service

位置：[`src/server/execution/index.js`](../../src/server/execution/index.js)

| # | 问题 | 修复 |
|---|---|---|
| E1 | 缺第 8 步契约检查：返回列缺失时静默填 null，从不抛 `SQLAPI_CONTRACT_MISMATCH` | 执行后比对结果列与 release 字段契约，缺失/类型不符 → `SQLAPI_CONTRACT_MISMATCH`（500 类，记录 invocation） |
| E2 | Invocation 仅在 consumer + binding + release 都存在时写入，403/404 拒绝无审计 | 从第 2 步（已认证）起任何失败都写 invocation（记录 outcome + code）；第 1 步认证失败写安全日志（不含 token） |
| E3 | binding `expiresAt` 未检查；凭据 `lastUsedAt` 不更新；author token 无过期/吊销/范围 | 补齐检查与更新；过期 binding → 403 |
| E4 | HMAC 密钥硬编码默认值 `"dataapi_kernel_secret"` | 必须来自 `DATAAPI_PARAM_HASH_KEY`；缺失时拒绝启动（dev insecure 除外） |
| E5 | UUID 校验形同虚设（≥5 字符即通过）；enum 比较对查询串类型不匹配；`pattern` 有 ReDoS 风险；请求字段未去重；POST body 的 `fields` 被忽略 | 严格 UUID 正则；先按声明类型转换再比较 enum；pattern 限长 + 在 propose 时用 safe-regex 类检查；字段去重；支持 body `fields` |
| E6 | 非 Kernel 错误原样抛出，HTTP 层用非目录码 `SQLAPI_BAD_REQUEST` 并泄露 message | 统一映射为 `SQLAPI_EXECUTION_FAILED`，响应只含 code + traceId，详情记服务端日志；所有响应码必须在错误目录中（加一个测试遍历断言） |
| E7 | 限流是固定窗口，文档写 token bucket | 可保留固定窗口，但命名和文档改为一致 |

---

## 5. P1/P2 —— HTTP 与 MCP 通道

### HTTP（[`src/server/http/index.js`](../../src/server/http/index.js)）
- **H1 路径参数不可用**：`/svc/orders/{id}` 只匹配字面量。实现模板匹配并抽取参数，参数 `source: path` 才从路径读取；propose 时校验 `source` 与 method 一致（GET 不允许 body 参数）。
- **H2 请求体无大小限制**：`readBody` 加上限（如 1 MB，超出 413）；替换已弃用的 `url.parse` 为 `new URL()`；同名查询参数出现数组时 400。
- **H3 缺失端点**：`POST /manage/apis/:id/debug`（服务器端 Debug Run，M3）；consumer / credential / binding 的吊销（DELETE 或 PATCH status）。
- **H4 Binding 校验**：创建时校验 consumer 与 API 存在、`allowedFields ⊆ active release 的允许字段`、记录 `approvedBy`（= 认证 actor）。
- **H5 Invocation 查询未按角色限定范围**（见 P0-3 表）。

### MCP（[`src/server/mcp/index.js`](../../src/server/mcp/index.js)）
- **M1** 只支持 POST JSON-RPC；文档声称 Streamable HTTP。实现规格要求的 Streamable HTTP（`Mcp-Session-Id`、GET SSE 流），或在文档中如实降级说明并开 issue。
- **M2** 通知（无 `id` 的消息，如 `notifications/initialized`）必须不返回响应（HTTP 202），当前返回 -32601。
- **M3** release 激活/回滚、binding 变化后发送 `notifications/tools/list_changed`（依赖 M1）。
- **M4** 认证失败以 HTTP 401 返回（含 `WWW-Authenticate`），工具级授权失败以 `isError: true` 的 tool result 返回，二者不要混用异常。
- **M5** tool 名 `_`↔`-` 映射有损（API id 本身含 `_` 时无法还原）：存储显式映射表或用确定性可逆编码。
- **M6** `outputSchema` 只应列出该 consumer binding 允许的字段属性。
- **M7** 更新 `protocolVersion` 至当前规范版本，并支持版本协商。

---

## 6. P2 —— Workbench 与 Skills

- **W1 Workbench 服务器模式（M6）未实现**：Studio Server 托管的 `app.js` 仍调用本地 `/api/*` 路由，指向服务器时页面不可用。需要：模式检测（local / server）、服务器模式走 `/manage/*` + author token 登录、审核收件箱、bindings、invocations 页面；治理页只显示服务器实际执行的状态（ADR-0024）。
- **W2 Skills**：`publish-review` skill 仍有"保持现有 lock"/让 agent 执行 approve 的描述。改为：agent 只能执行到 `propose`，随后停止并把候选链接交给人工审核；明确禁止 agent 调用 approve / activate。

---

## 7. 建议修复顺序

```mermaid
flowchart LR
  A["1 认证/授权<br/>P0-1..4"] --> B["2 持久化 Store<br/>P0-6"]
  B --> C["3 真实 PG 执行<br/>P0-5"]
  C --> D["4 审批/回滚/hash<br/>P1-1..6"]
  D --> E["5 SQL tokenizer/方言<br/>S1..S4"]
  E --> F["6 执行审计/契约<br/>E1..E7"]
  F --> G["7 HTTP 路径参数/端点<br/>H1..H5"]
  G --> H["8 MCP 协议<br/>M1..M7"]
  H --> I["9 CLI 服务器客户端<br/>P0-7"]
  I --> J["10 Workbench 服务器模式<br/>W1"]
  J --> K["11 修正证据文档<br/>P0-8"]
```

P0-8（证据文档降级为 Draft）可以**立即**做，不必等其它修复。

---

## 8. 必须新增的安全回归测试（对应规格）

修复完成的判定标准：以下测试全部存在且通过，且**不依赖** `DATAAPI_DEV_INSECURE`。

1. 无 token / 伪造 token / 已吊销 token 访问 `/manage/**` → 401。
2. `x-dataapi-actor` 头与请求体身份字段不影响认证结果。
3. proposer 审批自己的候选 → 403 `SQLAPI_SELF_APPROVAL`（即使 body 冒充他人）。
4. 无对应角色的 reviewer 审批 → 403；多 rule 需不同角色分别批准后才 Ready。
5. 审批后修改候选定义 → activate 409 `SQLAPI_APPROVAL_STALE`。
6. base release 过期 → 409 `SQLAPI_RELEASE_BASE_STALE`。
7. 无 binding 的 consumer 调用 → 403 且写入 invocation。
8. 请求未授权字段 → 403 `SQLAPI_FIELD_DENIED`；默认响应省略未授权字段并列出 `omittedFields`。
9. binding 过期 / consumer 吊销 → 403。
10. 注入字符串作为参数 → 按字面量绑定（真实 PG）。
11. 写语句（含数据修改 CTE、`SELECT INTO`）在静态检查和运行时只读事务两层都被拒绝（真实 PG）。
12. 超时 → `SQLAPI_EXECUTION_TIMEOUT`（真实 PG，`pg_sleep`）。
13. 错误响应不含驱动错误原文、SQL 文本、凭据；所有错误码 ∈ 错误目录。
14. Invocation 记录中不含参数明文与 token，仅含 HMAC。
15. 服务器重启后 release、binding、invocation 仍在。
16. 跨站 Origin 请求 `/manage/**` 不获得 CORS 许可。
17. 回滚到引入新风险的 release → `SQLAPI_PUBLISH_NEEDS_APPROVAL`。
