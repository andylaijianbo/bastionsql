# BastionSQL 同类项目功能差距分析

2026-12-22 ｜ 基线 `ba50327` ｜ 对照 20 个开源项目 ｜ 未修改代码

**结论先说。** BastionSQL 在「SQL 编译成受治理的 HTTP/MCP 能力」这条窄路上，比通用 REST-over-DB 工具多出审批、SoD、审计链、双平面凭证隔离和 AST 防火墙，这部分不是缺口。真正的差距集中在四处：**能接的数据库太少**、**企业身份接不进来**、**远程 MCP 客户端按 2026 规范连不上**、**消费方拿不到 SDK 和足够的查询语义**。其余差距大多属于「扩品类才需要」，不应为了对齐竞品清单而拉宽定位。

本文先给同类项目地图，再按「现有能力／功能矩阵／缺口」三层展开。工作台交互层面的对比见 [api-platform-workbench-comparison.md](api-platform-workbench-comparison.md)，本文不重复。竞品能力取自各自官方文档和仓库，未做逐项实测；版本和许可可能变化，落地前需复核。

> **落地状态（2026-12-22 更新）**　P0 与 P1 均已按本文建议完成首版落地，配置与用法见 [企业集成指南](../guides/enterprise-integration.md)。
>
> - **P0-1 数据源**：新增 SQL Server、Oracle 只读连接器（此前已完成 StarRocks/Doris、ClickHouse、Trino）；Hive 仍经 Trino 接入，未做直连。
> - **P0-2 企业登录**：OIDC 授权码 + PKCE 浏览器登录、首次登录建号、IdP 组→角色映射；SAML/LDAP/SCIM 未实现。
> - **P0-3 MCP OAuth 2.1**：PRM/AS 元数据（含数据面独立部署）、DCR、授权码 + PKCE、`client_credentials`、按绑定生成 scope 并在 HTTP/MCP 强制执行；DCR 与授权码状态保存在进程内存。
> - **P1-1 消费方 OAuth2**：`client_credentials`、scope、`bsql_o_` 短时令牌；静态 `bsql_c_*` 兼容保留。
> - **P1-2 查询语义**：契约级过滤/排序白名单（含 `between`），参数化绑定，拒绝脱敏字段，与 keyset 排序互斥，Studio 可编辑。
> - **P1-3 SDK/导出**：零依赖 TypeScript、Python SDK；目录新增 Python 片段与错误处理；Postman v2.1 / Bruno 集合导出；OpenAPI 导入按报告建议后置。
> - **P1-4 通知**：飞书/Slack/Teams/企业微信 Webhook 卡片、SMTP 邮件兜底、到期前 30/7/1 天幂等提醒、异常规则通知。
> - **P1-5 外部密钥**：Vault Transit、AWS KMS（SigV4，环境凭据或 EC2 实例角色），启动失败闭环、旧密钥过渡、审计密钥版本。
> - **P1-6 配额**：分钟/日/月请求窗口、单次行数上限、日/月行数/字节预算，429 带 `Retry-After` 与窗口头。
> - **P1-7 用量**：调用记录补充响应字节与 Agent 会话；按消费方 7/30 天用量视图、CSV 导出、简单异常规则与通知；不含货币成本换算。

## 一、同类项目地图

| 类别 | 代表项目 | 它们解决的核心问题 | 与 BastionSQL 的关系 |
| --- | --- | --- | --- |
| 数据库直出 API | [Hasura](https://github.com/hasura/graphql-engine)、[PostgREST](https://github.com/PostgREST/postgrest)、[Supabase](https://github.com/supabase/supabase) | 把表结构直接变成 GraphQL/REST，权限下沉到角色或 RLS | 接入广、查询语义强；缺发布治理和 MCP 安全面 |
| 数据平台/无代码 | [Directus](https://github.com/directus/directus)、[NocoDB](https://github.com/nocodb/nocodb)、[Teable](https://github.com/teableio/teable)、[DreamFactory](https://github.com/dreamfactorysoftware/dreamfactory) | 在既有库上叠管理界面、REST/GraphQL、角色与流程 | 连接器和身份体系成熟；治理深度不如 BastionSQL |
| SQL 审核与变更 | [Yearning](https://github.com/cookieY/Yearning)、[Archery](https://github.com/hhyo/Archery)、[SQLE](https://github.com/actiontech/sqle)、[Bytebase](https://github.com/bytebase/bytebase) | SQL 工单、DDL 审核、回滚语句、慢查询、Schema 迁移 | 覆盖 DDL 和 DBA 流程；不解决「API 发布」和 Agent 接入 |
| MCP / AI 网关 | [IBM ContextForge](https://github.com/IBM/mcp-context-forge)、[Kong AI Gateway](https://github.com/Kong/kong)、[Apache APISIX](https://github.com/apache/apisix) | MCP 联邦、工具注册、OAuth、Token/成本限流、内容护栏 | 协议和网关能力更全；没有 SQL 语义和审批链 |
| API 管理 | [WSO2 API Manager](https://github.com/wso2/product-apim)、[KrakenD](https://github.com/krakend/krakend-ce) | 开发者门户、订阅、版本、网关策略 | 门户和生命周期成熟；数据面不理解 SQL |
| 数据目录 | [DataHub](https://github.com/datahub-project/datahub)、[OpenMetadata](https://github.com/open-metadata/OpenMetadata) | 表/列级元数据、血缘、术语表、质量 | 资产发现和血缘更完整；不提供运行时数据面 |
| 查询与 BI（相邻） | [SQLPad](https://github.com/sqlpad/sqlpad)、[Metabase](https://github.com/metabase/metabase) | 人工临时查询、看板 | 与「禁止消费者任意 SQL」的定位相反，仅作边界参照 |

BastionSQL 的独特组合是：**CapabilityIR 同时生成 HTTP、OpenAPI 3.1、MCP 工具和验收用例**，加上 **作者/消费者双平面凭证隔离** 和 **发布审批 + 审计链**。同类项目通常只占其中一到两项。

## 二、现有能力边界

从源码可确认的现状：

- **接入**：PostgreSQL、MySQL/MariaDB/TiDB、StarRocks、Doris、ClickHouse、Trino、SQLite、HTTP upstream；只读事务（ClickHouse/StarRocks/Doris/Trino 走无事务只读路径）、连接池、超时、行数上限、NetGuard SSRF 防护、TLS/mTLS（[registry.go](../../internal/engine/datasource/registry.go)、[connectors.go](../../internal/engine/datasource/connectors.go)、[netpin.go](../../internal/engine/datasource/netpin.go)）。
- **SQL 安全**：WASM pgquery + TiDB 解析器；只读 SQL 禁止写语句和锁子句；写执行只允许单条 `INSERT/UPDATE/DELETE`，`DROP/ALTER/TRUNCATE/CREATE` 被拒绝（[analyzer.go](../../internal/kernel/sqlast/analyzer.go#L290)）。
- **数据面能力**：字段允许/脱敏/拒绝、五种脱敏方式（redact/hash/partial/email/phone）、OBO 部门/区域行级过滤、HMAC keyset 分页、参数化查询、响应缓存、每分钟限流、写幂等三态、Python 变换沙箱、跨 API 编排（[masking.go](../../internal/engine/guardrails/masking.go)、[obo.go](../../internal/engine/guardrails/obo.go)、[keyset.go](../../internal/engine/guardrails/keyset.go)、[types.go](../../internal/contract/types.go)）。
- **治理**：草稿、版本、环境晋级、候选审批、SoD、编辑锁、批量发布、回滚、访问申请/授权/复核、写工单、影响分析、验收用例、Mock、HMAC 审计链与外部检查点、快照导入导出（[governance](../../internal/governance)、[bundle.go](../../internal/governance/bundle/bundle.go)）。
- **身份**：本地账号密码 + 会话 CSRF、作者 Token、消费方 Token、设备码登录、RBAC、登录限流；OIDC 仅用于校验 OBO 委托令牌（[auth_handlers.go](../../internal/surface/httpcontrol/auth_handlers.go#L84)、[app.go](../../internal/app/app.go#L150)）。
- **AI/MCP**：`/mcp-author` 六个安全工具；`/mcp` 提供 `tools/list`、`tools/call`、`resources/list`、`resources/read`，支持渐进式工具集（[mcpauthor/handler.go](../../internal/surface/mcpauthor/handler.go#L98)、[mcpconsumer/handler.go](../../internal/surface/mcpconsumer/handler.go#L132)）。
- **运维**：Prometheus 指标、W3C traceparent + OTLP、结构化日志、healthz/readyz、审计校验、备份恢复、Key 轮换、Helm/Compose、控制面/数据面分角色部署（[ops/routes.go](../../internal/surface/ops/routes.go)、[ops_cmds.go](../../internal/cli/ops_cmds.go)）。
- **体验**：Workbench 覆盖概览、目录、Studio、组件、治理、数据源、我的应用、消费方、IAM、可观测性；Schema 选表生成草稿已存在（[SchemaQueryDraft.tsx](../../web/src/views/studio/SchemaQueryDraft.tsx)）。

这不是一个「缺功能」的项目，而是一个**边界很清楚、深度集中在治理**的项目。下面的缺口要按「是否伤害当前定位」来取舍。

## 三、功能矩阵

### 3.1 接入与查询

| 能力 | BastionSQL | 同类代表 | 判断 |
| --- | --- | --- | --- |
| PostgreSQL / MySQL / SQLite | 有 | Hasura、PostgREST、Directus 均有 | 对齐 |
| SQL Server / Oracle | 有（只读） | Directus、DreamFactory、Bytebase 支持 | 对齐 |
| ClickHouse / StarRocks / Doris | 有（只读；StarRocks/Doris 默认 9030） | Bytebase 支持 ClickHouse；StarRocks 走 MySQL 协议 | 对齐（写入待补） |
| Hive / Trino / Snowflake / BigQuery | Trino 有（只读）；Hive 可经 Trino | Hasura v2 支持 BigQuery；OpenMetadata 连接器覆盖 | 部分 |
| MongoDB / Redis / Elasticsearch | 无 | DreamFactory 支持 MongoDB 等 NoSQL | 缺失（可后置） |
| REST/HTTP upstream | 有（参数化 + SSRF 防护） | Kong/APISIX 是纯代理 | 差异化 |
| GraphQL | 无 | Hasura、Directus、Supabase | 缺失（定位选择） |
| 实时订阅 / CDC | 无 | Hasura subscriptions、Supabase Realtime | 缺失（定位选择） |
| 表/列选择生成 API 草稿 | 有 | Hasura RESTified、Directus | 对齐 |
| 通用过滤操作符（gt/in/between/like…） | 有（契约白名单，参数化） | PostgREST、Hasura 的查询语言 | 对齐 |
| 动态排序 / 字段选择 | 排序白名单（与 keyset 互斥）；字段可请求子集 | PostgREST、Hasura | 对齐 |
| 通用聚合/分组 | 只能作者写进 SQL | PostgREST 聚合、Hasura aggregate | 部分 |
| OpenAPI 3.1 导出 | 有 | PostgREST、Directus、DreamFactory | 对齐 |
| OpenAPI 导入为 API | 无（P1 明确后置） | DreamFactory、Kong 可导入 | 后置 |
| 客户端 SDK / 代码片段 | 有（TS/Python 薄 SDK + cURL/TS/Python/MCP 片段） | Directus SDK、Supabase SDK | 对齐 |

### 3.2 治理与安全

| 能力 | BastionSQL | 同类代表 | 判断 |
| --- | --- | --- | --- |
| 发布审批 / SoD / 编辑锁 | 原生 | 多数竞品无，需外接 CI | **领先** |
| 访问申请 / 授权复核 / 到期提醒 | 有 | WSO2 订阅、Bytebase 审批 | 对齐 |
| 写工单 / 幂等 / dry-run | 有 | 竞品少有 | **领先** |
| SQL AST 防火墙 | 有 | PostgREST 依赖 DB 权限；Hasura 依赖 RLS | **领先** |
| 字段脱敏 | 5 种 | Hasura 列权限；Bytebase 动态脱敏 | 对齐（缺 tokenization/FPE） |
| 行级隔离 | OBO 部门/区域列 | Hasura 布尔表达式；PostgREST RLS | 部分（表达式能力弱） |
| 企业 SSO 登录 | 有（OIDC 浏览器登录 + 组角色映射；无 SAML/LDAP） | Directus 支持 OAuth2/OIDC/LDAP/SAML | 部分对齐 |
| SCIM 用户同步 | 无 | 企业版常见 | **缺失** |
| 消费方 OAuth2 / Scope | 有（client_credentials + 授权码 + 绑定 scope） | WSO2、Kong、APISIX | 对齐 |
| 外部 KMS / Vault | 有（Vault Transit / AWS KMS） | 企业版常见 | 对齐 |
| 审计链 / 检查点 | 有 | 少数竞品有 | **领先** |
| 审计导出到 SIEM | 仅 API/CLI 查询 | DataHub/Bytebase 有集成 | 部分 |
| 数据分类分级 / PII 扫描 | 仅字段 `sensitive` 标记 | OpenMetadata、DataHub | 缺失 |
| 限流 | 分钟/日/月窗口 + 单次行数 + 日/月行数/字节预算 | Kong/APISIX 多窗口、Token/成本 | 对齐（无 Token/成本） |
| 缓存 | LRU + TTL + singleflight | APISIX/Kong 缓存插件 | 对齐 |

### 3.3 AI / MCP

| 能力 | BastionSQL | ContextForge / Kong / APISIX | 判断 |
| --- | --- | --- | --- |
| SQL 能力编译成 MCP 工具 | 有，且带字段/行级护栏 | 通常只做代理，不理解 SQL | **领先** |
| 作者工具与人工审批分离 | 6 个工具，禁 approve/activate | 少见 | **领先** |
| OBO 委托身份 | 有 | 少见 | **领先** |
| MCP resources | 有（目录摘要） | 有 | 对齐 |
| MCP prompts / sampling / elicitation | 无 | 部分支持 | 缺失 |
| OAuth 2.1 资源服务器（RFC 9728 / DCR / CIMD） | 有（PRM/AS/DCR/PKCE/scope；CIMD 未实现） | Kong、ContextForge 支持 | 对齐 |
| 上游 MCP 联邦/注册表 | 无 | ContextForge 核心能力 | 缺失（定位选择） |
| A2A / Agent 注册 | 无 | ContextForge 支持 | 缺失（定位选择） |
| Token/成本预算 | 请求/行/字节预算，无 Token 或货币成本 | Kong AI Rate Limiting、APISIX ai-rate-limiting | 部分 |
| 内容护栏（提示注入/敏感内容） | 无 | Kong/APISIX 有 AI 护栏插件 | 缺失（可后置） |

### 3.4 运维与体验

| 能力 | BastionSQL | 同类代表 | 判断 |
| --- | --- | --- | --- |
| 单二进制 / 嵌入 UI | 有 | 少有 | **领先** |
| GitOps CLI | 有（lint/plan/apply/diff） | Bytebase、WSO2 | 对齐 |
| Helm / Compose / 分平面 | 有 | 常见 | 对齐 |
| Terraform Provider / K8s Operator | 无 | Bytebase、Kong 有 | 缺失 |
| 多租户 / 工作区 | 无（单组织） | Directus、Supabase、Bytebase | 缺失 |
| 内置告警与通知渠道 | 有（飞书/Slack/Teams/企业微信卡片、SMTP 邮件、异常规则） | Kong/APISIX 有告警集成 | 对齐 |
| 按消费方/Agent 用量与成本 | 有（7/30 天用量 + CSV，无货币成本） | Kong/APISIX 有 | 对齐 |
| 异常检测 | 有（错误率/调用量/P95 简单规则） | 商业网关/目录有 | 对齐 |
| 交互式 API 文档 / Try-it | 有沙箱与目录文档 | Swagger UI、Directus 文档 | 部分 |
| Postman / Bruno 集合导出 | 有（预配置 Bearer 鉴权） | 常见 | 对齐 |
| DDL / Schema 迁移 / 慢查询 | 无（写执行禁止 DDL） | Yearning、Archery、SQLE、Bytebase | 缺失（扩品类） |
| 表级数据目录 / 血缘 / 质量 | API 目录 + 列影响 | DataHub、OpenMetadata | 部分（扩品类） |

## 四、真正影响当前定位的缺口

### P0-1　数据源覆盖不足，接不进团队现有的数仓

**现状**　数据源注册已支持 PostgreSQL、MySQL/MariaDB/TiDB、StarRocks、Doris、ClickHouse、Trino、SQLite 和 HTTP upstream（[registry.go](../../internal/engine/datasource/registry.go)、[connectors.go](../../internal/engine/datasource/connectors.go)）。ClickHouse 使用专用语法解析器，消费者 SQL 拒绝 `system` 库、表函数、`SETTINGS`、`FORMAT`；Trino 拒绝 `system.*`；StarRocks/Doris/ClickHouse/Trino 目前只读。REST 与 MCP 两种协议已经打通。

**同类**　Directus 覆盖 PostgreSQL、MySQL/MariaDB、SQL Server、Oracle、SQLite、CockroachDB；DreamFactory 覆盖 SQL Server、Oracle、MongoDB 等；Bytebase 覆盖 20+ 引擎；Hasura v2 支持 PostgreSQL、SQL Server、BigQuery。

**为什么重要**　如果目标是承接本工作区常见的 Hive、StarRocks、Dataphin 资产，当前版本无法直接发布这些库上的 API。单这一个缺口就会把产品限制在 PG/MySQL 小范围试点，后面的治理能力再强也用不上。

**建议**　先补纯 Go 驱动、且不破坏零 CGO 的引擎：ClickHouse、StarRocks/MySQL 协议（可复用现有 MySQL 执行器）、Trino（presto 协议）。SQL Server 用 `go-mssqldb`，Oracle 评估 `go-ora`。Hive 需要独立评估 Thrift 依赖和元数据延迟；如果短期做不了，至少在目录里明确标注「不支持」，避免实施时才发现。

**实施状态（2026-12-22）**　已完成：StarRocks/Doris（MySQL 协议，默认 9030）、ClickHouse（`clickhouse-go` + 专用语法解析器）、Trino（`trino-go-client`）、SQL Server（`go-mssqldb`，`?` 占位符经驱动转换）、Oracle（`go-ora`，`:N` 占位符）。六者均为只读；Hive 未做直连，经 Trino 接入。

**验收**　对每种新引擎跑同一组用例：选表生成草稿、只读查询、参数化、字段脱敏、行数上限、超时、错误映射、Schema 内省。StarRocks 复用 MySQL 路径时，要单独验证 `information_schema` 差异和分页语法。

### P0-2　平台登录只有本地账号，企业身份接不进来

**实施状态（2026-12-22）**　已完成 OIDC 浏览器登录（授权码 + PKCE、state/nonce、discovery、首次登录确定性建号、IdP 组→角色映射、`auth.oidc_login` 审计）与登录页 SSO 入口。SAML/LDAP/SCIM 未实现；OIDC 用户停用后的会话 TTL 失效沿用现有会话机制。


**现状**　`/auth/login` 校验本地用户名密码（[auth_handlers.go](../../internal/surface/httpcontrol/auth_handlers.go#L84)）。OIDC 配置存在，但只用于数据面校验 `X-Delegated-User-Token`，不用于平台登录（[app.go](../../internal/app/app.go#L150)）。没有 SAML、LDAP、SCIM。

**同类**　Directus 支持 OAuth2、OpenID、LDAP、SAML；Bytebase、WSO2 都提供企业 SSO。

**为什么重要**　内部平台落地时，账号生命周期、离职禁用、审计归属都依赖企业 IdP。让管理员在 BastionSQL 里手工建账号，短期能跑，长期一定会和 HR/AD 对不上。SCIM 缺失还会让「离职后 Token 仍在」成为审计问题。

**建议**　第一步做 OIDC 授权码登录（复用现有 JWKS/Issuer/Audience 配置），把 `sub`/`email`/`groups` 映射到账号和角色；第二步做 SAML/LDAP；第三步做 SCIM 或至少提供「IdP 组 → 角色」的定时同步。保留本地账号作为 break-glass。

**验收**　IdP 用户首次登录自动建号；组变更后下一次登录权限生效；禁用用户在 IdP 侧停用后无法登录，已有会话在 TTL 内失效；审计记录登录方式与 IdP subject。

### P0-3　远程 MCP 客户端按 2026-07-28 规范连不上

**实施状态（2026-12-22）**　已完成 RFC 9728 PRM（控制面与数据面独立部署均提供）、AS 元数据、DCR、授权码 + PKCE、`client_credentials`、401 `WWW-Authenticate`、`bsql_o_` 无状态签名令牌、按绑定生成 scope 并在 HTTP/MCP 强制执行。DCR 客户端与授权码保存在进程内存，多副本部署需粘性会话。


**现状**　`/mcp` 使用消费者静态 Bearer Token（`bsql_c_*`），另有设备码登录供 CLI 使用；没有 OAuth 2.1 资源服务器元数据、动态客户端注册或授权码流程（[mcpconsumer/handler.go](../../internal/surface/mcpconsumer/handler.go#L132)、[auth_handlers.go](../../internal/surface/httpcontrol/auth_handlers.go#L193)）。

**同类**　MCP `2026-07-28` 规范要求 HTTP 传输的服务器作为 OAuth 2.1 资源服务器：通过 RFC 9728 发布 Protected Resource Metadata，客户端按 CIMD、预注册或 DCR 注册，授权请求携带 RFC 8707 `resource`，PKCE S256 强制（[授权规范](https://modelcontextprotocol.org/specification/2026-07-28/basic/authorization)、[安全注意事项](https://modelcontextprotocol.org/specification/2026-07-28/basic/authorization/security-considerations)）。Kong 已经提供 MCP 服务器实体和身份感知策略（[Kong MCP](https://developer.konghq.com/ai-gateway/mcp/)），ContextForge 支持 OIDC/SSO 与上游 MCP 联邦（[features](https://github.com/IBM/mcp-context-forge/blob/main/docs/docs/overview/features.md)）。

**为什么重要**　Claude、ChatGPT 等远程连接器按规范做发现和注册；只给静态 Token 时，用户要么手工粘贴长期凭证，要么根本连不上。对「AI Agent 网关」这个定位，这是协议合规问题，不是可选增强。

**建议**　先做最小合规面：`/.well-known/oauth-protected-resource` 返回 `resource` 和授权服务器地址；`401` 带 `WWW-Authenticate: Bearer resource_metadata=...`；支持授权码 + PKCE；令牌里带 `sub`、`consumer`、`scope`，映射到现有绑定。DCR 可以后置，先支持预注册客户端。复用现有 OIDC 验证器，不要另起一套身份体系。

**验收**　用标准 MCP 客户端完成发现、注册、授权、`tools/list`、`tools/call`；无 Token 时返回 401 和正确的 `WWW-Authenticate`；错误 Token 不得降级为匿名；授权码流程结束后只能拿到该消费者被绑定的工具。

### P1-1　消费方凭证模型只有静态 Token

**实施状态（2026-12-22）**　已支持 `client_credentials`、scope 收窄、`bsql_o_` 短时令牌（1 小时）与静态 Token 兼容路径；绑定撤销后 scope 立即收窄，新令牌失效。客户端密钥轮换/refresh token 未实现。


**现状**　消费方通过 Token 访问，绑定决定字段和每分钟额度（[binding_store.go](../../internal/store/sqlstore/binding_store.go#L52)）。没有 OAuth2 `client_credentials`、没有 scope、没有客户端密钥轮换。

**同类**　WSO2、Kong、APISIX 都以 OAuth2 客户端为主体，支持 scope、密钥轮换和按应用配额。

**为什么重要**　服务端到服务端接入时，静态 Token 一旦泄漏只能整枚撤销；无法表达「这个应用只能读订单，不能读客户」。现有绑定已经能表达字段，但协议层没有 scope，外部系统对接时要额外解释。

**建议**　增加 OAuth2 客户端凭证模式，scope 由绑定生成（如 `api:orders:read`），Token 短时效 + refresh/rotation；保留静态 Token 作为兼容路径。审计里记录客户端 ID 和 scope。

**验收**　客户端用 `client_credentials` 换取短时 Token；scope 外的 API 返回 403；轮换旧密钥后旧 Token 在过期前仍可用、到期后失效；绑定撤销后新 Token 立即失效。

### P1-2　查询语义只有作者预置参数，容易走向 API 爆炸

**实施状态（2026-12-22）**　已实现 `api.query.filters` 与 `api.query.sort` 白名单：后缀/前缀两种操作符写法、`in/between/like/isnull/notnull`、参数绑定、脱敏/禁止字段拒绝、与 keyset 互斥；OpenAPI 与 MCP schema 自动暴露，Studio Settings 可编辑。


**现状**　参数来自契约定义，支持 Query/Path/Body/Header、枚举、正则、默认值（[params.go](../../internal/kernel/params/params.go#L25)）。字段可以请求子集，分页只支持 keyset 和固定 `orderBy`（[types.go](../../internal/contract/types.go#L84)）。消费者不能临时加过滤条件或改排序；HTTP upstream 没有分页和续取机制，`pageSize`/`cursor` 会被忽略（见 [Dataphin e2e D-05](dataphin-e2e-verification-2026-12-21.md#L67)）。

**同类**　PostgREST 提供完整的过滤、排序、分页、嵌入资源语法；Hasura 的 GraphQL 参数可以任意组合，权限以布尔表达式约束。

**为什么重要**　同一个订单表，按状态、地区、时间、金额区间组合，如果每种组合都发一个 API，目录很快膨胀，审批也会疲劳。BastionSQL 的卖点是「受治理」，不是「每加一个筛选就发一版」。

**建议**　在契约里声明可过滤字段白名单和允许的操作符（eq/ne/gt/gte/lt/lte/in/like/between），由 AST 层把查询参数改写成参数化谓词；排序字段同样白名单。不要开放任意 SQL 片段，也不要让消费者决定表名。聚合可以后续用「声明式 groupBy + 指标」补，仍然走 AST 校验。

**验收**　同一 API 支持 `status=paid&amount_gte=100&sort=-created_at`；未在白名单的字段返回 `BASTION_PARAM_INVALID`；注入字符串被拒绝；脱敏字段不能作为过滤条件（或明确允许但记录审计）；生成的 SQL 仍通过现有防火墙。

### P1-3　消费方拿不到 SDK、代码片段和可导入的契约

**实施状态（2026-12-22）**　已完成零依赖 TypeScript/Python SDK、目录 cURL/TypeScript/Python/MCP 片段（含错误处理）、Postman v2.1 与 Bruno 集合导出（预配置 Bearer 鉴权）。OpenAPI 导入按本节建议后置。


**现状**　有 `/svc/_openapi`、目录文档和沙箱，但没有第一方 SDK、按语言生成的调用片段、Postman/Bruno 集合导出，也不能把已有 OpenAPI 导入成 API。

**同类**　Directus 和 Supabase 有官方 SDK；DreamFactory 和 Kong 支持 OpenAPI 导入；PostgREST 生态有大量生成器。

**为什么重要**　接入团队的第一小时决定采用率。现在他们要先读目录、拼 curl、处理错误码和分页游标；有 SDK 的话这些都能省掉。OpenAPI 虽然能被外部生成器消费，但鉴权、分页、错误结构这些「本产品特有」的部分不会被自动处理。

**建议**　先做 TypeScript 和 Python 两个薄 SDK（认证、重试、分页迭代器、错误类型），再加目录里的多语言代码片段和一键导出 Postman/Bruno。OpenAPI 导入可以放到下一阶段，但它是「接管存量 API」的关键入口。

**验收**　从目录复制 TypeScript 片段能直接跑通沙箱；SDK 正确处理 401/403/429、`X-RateLimit-*`、keyset 游标和 `BASTION_*` 错误码；导出的集合在 Postman/Bruno 中无需手工改鉴权。

### P1-4　审批和到期提醒出不了工作台

**实施状态（2026-12-22）**　已完成飞书/Slack/Teams/企业微信 Webhook 原生卡片（按域名自动识别，复用重试与投递状态）、SMTP 邮件兜底、候选/审批/到期/写工单/限流事件通知、30/7/1 天幂等提醒与工作台深链。通知只包含白名单标量字段。


**现状**　有签名 Webhook（HMAC-SHA256、重试、投递记录）和 Prometheus 告警规则示例（[webhook.go](../../internal/governance/webhook.go#L310)、[alert-rules-example.yml](../ops/alert-rules-example.yml)）。没有内置邮件、飞书、Slack、Teams 通知模板，也没有告警规则管理界面。

**同类**　Kong/APISIX 有告警与通知集成；WSO2 有订阅和审批通知；企业审批工具普遍支持 IM 卡片。

**为什么重要**　审批人不会一直开着 Workbench。没有 IM 通知，候选会卡在「没人知道要审」；授权到期提醒也只发给「我的应用」页面，实际没人看。对内部平台，这直接决定流程能不能跑起来。

**建议**　先做飞书/企业微信/Slack 的 Webhook 模板（复用现有签名投递器），把候选提交、审批通过/拒绝、授权到期、写工单待审、限流触发这几类事件做成可配置通知；邮件作为兜底。不要自研完整告警引擎，先把 Prometheus 规则和通知渠道接起来。

**验收**　候选提交后 1 分钟内审批群收到卡片，卡片能跳回 Workbench 对应候选；到期前 30/7/1 天各提醒一次且不重复；Webhook 失败有重试和可见的投递状态；通知内容不包含 Token 或连接串。

### P1-5　密钥只支持环境变量主密钥

**实施状态（2026-12-22）**　已完成 Vault Transit 与 AWS KMS（SigV4，显式凭据或 EC2 实例角色）envelope decrypt；不可用时启动失败，旧密钥过渡可读，新写入使用新密钥，启动记录 `keyring.loaded` 审计。环境变量模式保留。


**现状**　AES-256-GCM KeyRing 从 `BASTION_MASTER_KEY` 派生，支持轮换（[metadata.go](../../internal/app/metadata.go#L24)）。数据源密码和 upstream 头用 KeyRing 加密。没有 Vault、AWS KMS、GCP KMS、Azure Key Vault 集成。

**同类**　企业版 API 网关和数据库治理产品普遍支持外部密钥管理；Bytebase、Kong 企业版都有。

**为什么重要**　生产环境把主密钥放在环境变量里，等于把「所有数据源凭证」的保护级别降到「能读 Pod 环境变量就能读全部」。内部安全评审通常会卡这一条。

**建议**　抽象 `KeyProvider` 接口，先支持 Vault Transit 和 AWS KMS 的 envelope decrypt；启动时只取数据密钥，不落盘。保留环境变量作为开发模式。轮换流程要覆盖「旧密钥解密、新密钥加密」的过渡期。

**验收**　主密钥不在环境变量和进程参数中出现；Vault/KMS 不可用时启动失败并给出明确错误；轮换后旧数据仍可读，新写入使用新密钥；审计记录密钥版本。

### P1-6　配额只有每分钟请求数

**实施状态（2026-12-22）**　已完成分钟/日/月请求窗口、单次行数上限、日/月行数/字节预算；超限返回 429 与 `Retry-After`、配额窗口头；绑定编辑界面可配置。MCP 与 HTTP 共用同一绑定计数器。


**现状**　`Limiter` 按 scope 做每分钟窗口，PG 共享计数；绑定上有 `rate` 字段（[limiter.go](../../internal/engine/ratelimit/limiter.go#L123)）。API 级别有 `maxRows` 和超时，但没有按天/按月配额、没有行数/字节预算、没有 Token/成本预算。

**同类**　Kong 的 AI Rate Limiting 支持按 Token 和成本；APISIX 的 `ai-rate-limiting` 支持 total/prompt/completion tokens；云网关普遍支持多窗口和配额包。

**为什么重要**　AI Agent 的重试和循环会在几分钟内打满配额，但真正让 DBA 紧张的是「一天扫了多少行」「这个 Agent 这周花了多少」。只有每分钟请求数，既拦不住大查询，也解释不了成本。

**建议**　在现有计数器上加窗口维度（分钟/小时/天/月），增加「每次调用行数」和「累计扫描行数」预算；对 MCP 工具调用额外记录估算 token（如果有上游模型）或至少记录响应字节。配额超限返回 `429` 并带 `Retry-After` 和剩余额度。

**验收**　同一消费者在分钟窗口内被限流、跨天后恢复；单次查询超过行数预算被拒绝或截断并标记；按消费方导出日/周用量；MCP 调用与 HTTP 调用共享同一配额视图。

### P1-7　可观测性有指标，缺「按人和按 Agent」的账

**实施状态（2026-12-22）**　已完成调用记录的响应字节与 Agent 会话字段、按消费方 7/30 天用量聚合（调用量、错误率、P95、行数、字节、渠道、拒绝原因）、CSV 导出、工作台用量面板与简单异常规则（错误率/调用量/P95）通知；未做货币成本换算。


**现状**　Prometheus 指标、OTLP、trace ID、调用趋势、P95、拒绝原因都有（[ops/routes.go](../../internal/surface/ops/routes.go#L149)、[ObservabilityView.tsx](../../web/src/views/ObservabilityView.tsx)）。但按消费方/Agent 的用量、错误率、成本视图比较薄，异常检测没有。

**同类**　Kong/APISIX 的网关分析、WSO2 的订阅分析、DataHub 的资产使用分析。

**为什么重要**　平台方要回答「哪个团队在用、哪个 API 最慢、哪个 Agent 在刷」。现在能查单条 trace，但要做容量规划和成本分摊还得自己写 PromQL。

**建议**　在调用记录上补消费方、Agent、工具名、行数、响应字节的聚合；工作台加「按消费方」视图和 CSV 导出；异常检测先做简单规则（错误率突增、单消费者调用量突增、P95 突增），复用现有告警通道。

**验收**　能按消费方看 7/30 天调用量、错误率、P95、拒绝原因；能导出 CSV；规则触发后进入通知渠道；零样本显示「暂无调用」而不是 100% 成功。

## 五、扩品类才需要的缺口

这些不是当前定位的漏洞，只有明确要进入相邻市场时才做。

1. **DDL / Schema 变更治理**：Yearning、Archery、SQLE、Bytebase 的主场。BastionSQL 明确只允许 DML，DDL 被 AST 拒绝。如果客户要「API 发布 + 表结构变更」一站式，需要另做变更工单、回滚 SQL、Schema diff、慢查询分析；这会显著扩大产品面。
2. **表级数据目录与血缘**：DataHub/OpenMetadata 覆盖表、列、看板、管道、ML 模型的血缘和术语表。BastionSQL 只有 API 目录和列影响分析，做的是「API 到消费方」这一段。接 OpenMetadata/DataHub 做元数据同步，比自建更划算。
3. **多租户/工作区**：Directus、Supabase、Bytebase 都按项目/工作区隔离。BastionSQL 是单组织模型，做 SaaS 或集团多租户要改存储、RBAC、审计、配额的全链路。
4. **GraphQL 与实时订阅**：Hasura/Supabase 的核心。MCP 已经覆盖 Agent，REST 覆盖应用；除非客户明确要求 GraphQL 或 CDC，不建议为此增加一套查询编译器和订阅基础设施。
5. **MCP 联邦与 A2A**：ContextForge 的定位是「站在所有 MCP 服务器前面」。BastionSQL 只暴露自己编译的工具；要做联邦，需要注册表、健康检查、工具聚合、冲突解决，和当前「SQL 能力治理」是两种产品。
6. **Terraform Provider / K8s Operator**：Helm 已经够单集群部署；只有在平台化交付、多环境自动化时才需要 CRD 和 Provider。
7. **数据质量断言**：OpenMetadata 有 profiler 和 test suite。BastionSQL 的验收用例针对 API 输出，不针对源表；如果要做，应该复用现有验收框架，而不是新建一套。

## 六、不建议补的

- **L4/L7 代理与 WAF 插件运行时**：README 已明确交给 Envoy/Nginx。补这块会失去「单二进制、窄数据面」的优势。
- **面向消费者的任意 SQL**：这会直接破坏 AST 防火墙、字段权限和审计模型。人工临时查询应该走独立产品（SQLPad/Archery），并用只读账号和审批隔离。
- **自研多节点共识/Redis 集群**：现有「无状态数据面 + PostgreSQL」已经够水平扩展；引入 Raft 会把运维复杂度拉满。
- **无代码表格 UI / BI 看板**：NocoDB、Metabase 的赛道，和「治理型 API 平台」的用户不是同一批。
- **为了对齐 Hasura 而做 GraphQL**：除非有明确的客户需求；MCP 的工具调用已经覆盖 Agent 场景。

## 七、建议路线图

| 阶段 | 目标 | 具体项 |
| --- | --- | --- |
| 0–4 周 | 让现有客户能真正接入 | StarRocks/ClickHouse/Trino 连接器；OIDC 登录；MCP OAuth 2.1 最小合规面；飞书/Slack 通知 |
| 1–3 月 | 降低接入成本、补企业门槛 | TypeScript/Python SDK + 代码片段；OAuth2 客户端凭证 + scope；多窗口/行数配额；Vault/KMS；按消费方用量视图 |
| 3–6 月 | 提升查询表达力和运维深度 | 声明式过滤/排序白名单；Postman/Bruno 导出；OpenAPI 导入；Schema 漂移检测；SIEM 导出；Terraform Provider 评估 |

排序依据：先解决「接不进、登不上、连不上」，再解决「接得慢、管不住、算不清」，最后才是「扩品类」。

## 八、参考

- Hasura GraphQL Engine：<https://github.com/hasura/graphql-engine> ｜ 权限模型：<https://hasura.io/docs/2.0/auth/authorization/permissions/>
- PostgREST：<https://github.com/PostgREST/postgrest> ｜ 文档：<https://docs.postgrest.org/en/stable/>
- Supabase：<https://github.com/supabase/supabase>
- Directus：<https://github.com/directus/directus>
- NocoDB：<https://github.com/nocodb/nocodb> ｜ Teable：<https://github.com/teableio/teable>
- DreamFactory：<https://github.com/dreamfactorysoftware/dreamfactory>
- Yearning：<https://github.com/cookieY/Yearning> ｜ Archery：<https://github.com/hhyo/Archery>
- SQLE：<https://github.com/actiontech/sqle> ｜ Bytebase：<https://github.com/bytebase/bytebase> ｜ SQL Review：<https://www.bytebase.com/sql-review/>
- IBM ContextForge：<https://github.com/IBM/mcp-context-forge> ｜ 功能：<https://github.com/IBM/mcp-context-forge/blob/main/docs/docs/overview/features.md>
- Kong AI Gateway MCP：<https://developer.konghq.com/ai-gateway/mcp/>
- Apache APISIX AI Gateway：<https://apisix.apache.org/ai-gateway/>
- WSO2 API Manager：<https://github.com/wso2/product-apim> ｜ KrakenD：<https://github.com/krakend/krakend-ce>
- DataHub：<https://github.com/datahub-project/datahub> ｜ OpenMetadata：<https://github.com/open-metadata/OpenMetadata>
- MCP 授权规范（2026-07-28）：<https://modelcontextprotocol.org/specification/2026-07-28/basic/authorization>
- MCP Elicitation：<https://modelcontextprotocol.org/specification/2026-07-28/client/elicitation>
