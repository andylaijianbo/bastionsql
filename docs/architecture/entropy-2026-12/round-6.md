# 第六轮治理 · 2026-12-23

隔离分支 `arch/entropy-2026-12-r6` 从 `f8911a1`（含 `5318c65` 企业能力与 TanStack Router 工作台重构，以及 Swarm 安全/HA/SDK 改进 `75ba285`、`69f1427`、`ce57641`、`d68a66c`、`f8911a1`）开始。沿用[第五轮治理](round-5.md)与 `internal/architecture` 的分层依赖约束；新增决策见 [ADR 0050](../../adr/0050-dialect-and-query-vocabularies.md)。

## 架构与状态所有权增量

相对第五轮（`361e136`），本轮聚焦于 `5318c65` 引入多数据源、OIDC 登录、MCP OAuth 2.1、查询白名单及 shadcn-admin UI 之后出现的新熵增与偏离：

- **出站 HTTP 与 SSRF 边界**：`datasource.NetGuard.NewHTTPClient(timeout, maxRedirects)` 统一封装拨号绑定、协议校验、重定向跳数限制与跨主机 `Authorization` 头剥离；`app.go` 全部 4 处外部 HTTP 客户端（OBO JWKS、Webhook、审计检查点 Sink、OIDC 浏览器登录）均通过它构建，修复了 OIDC 登录未传受保护 `HTTPClient` 的 SSRF 绕过风险。
- **跨语言方言与查询词汇表**：`kernel/sqlast/dialect.go` 统一 SQL 方言归一化、标识符引号与派生表别名；`contract` 导出 `DatasourceDialects` 与 `QueryFilterOperators`；`web/src/api/client.ts` 维护受双向契约测试保护的只读镜像。
- **数据源适配层内聚拆分**：将 1034 行的 `internal/engine/datasource/registry.go` 拆为 `registry.go`（466，池缓存/单飞/熔断/`networkSQLDrivers`）、`schema.go`（417）、`connectors.go`（366，全部 DSN/连接器构建）、`sqlite.go`（256）、`read.go`（246）、`netpin.go`（226）与 `write.go`（216），同包零行为变化、零浅包装层。
- **认证前缀与防回归**：`kernel/authn` 收拢全部 5 个凭证/OAuth 前缀，`token_prefix_test.go` 覆盖 `bsql_a_`、`bsql_c_`、`bsql_o_`、`bsql_client_`、`bsql_secret_` 与 `wt_`。
- **前端模板去熵与表单归一**：清理 shadcn-admin 引入但未被生产代码引用的文件、样式、导出与 Radix 依赖，登录页统一使用 `inputCls`/`fieldLabelCls`，并增加“禁止 `components/ui` 和 `lib` 孤立文件”的自动化测试。

~~~mermaid
flowchart TD
  App["app.Build"] --> NG["NetGuard.NewHTTPClient"]
  NG --> OIDC["OIDC 登录 & OBO JWKS"]
  NG --> WH["Webhook & 审计检查点"]
  Contract["contract (Dialects / QueryOps)"] --> Compiler["contract/compiler"]
  Contract --> GuardTest["internal/architecture/web_contract_test"]
  SQLAST["kernel/sqlast/dialect"] --> Guardrails["engine/guardrails"]
  SQLAST --> DS["engine/datasource (registry/read/sqlite/connectors)"]
  GuardTest --> Client["web/src/api/client.ts"]
  Client --> UIViews["DatasourcesView / SqlEditor / SchemaQueryDraft"]
~~~

## 本轮批次与提交

| 批次 | 内容 | Commit |
| --- | --- | --- |
| 6A | 新增 `NetGuard.NewHTTPClient`，迁移 `app.go` 3 处内联客户端并补齐 OIDC 登录防护与单测 | `2d39dbb` |
| 6B | 建立 `kernel/sqlast/dialect.go`、`contract.DatasourceDialects` 与 Web 镜像及双向契约约束 | `14e36c0` |
| 6C | 导出 `contract.QueryFilterOperators` 与 Web 镜像测试；补齐 OAuth 前缀常量与 AST 约束 | `94d0c86` |
| 6D | 拆分 `datasource/registry.go`（1034 行）为 `registry`/`read`/`sqlite`/`connectors` 四个内聚文件；同步 `error_messages_test.go` 白名单键 | `c6c2a06` |
| 6E | 删除 5 个孤立 UI/工具文件与死 CSS/导出，迁移 `LoginView` 至 `inputCls`/`fieldLabelCls`，卸载 2 个无用 Radix 依赖，新增 no-orphan-ui 约束（+43/-503） | `0728bba` |
| 6F | 收拢 `registry.go` 的 `networkSQLDrivers` 列表；`governance/notify.go` 的 `WebhookFormatForURL` 复用 `WebhookHost` | `6cd970a` |

## 任务池

| 类别 | 事项与处置 |
| --- | --- |
| 已收敛 | `NetGuard.NewHTTPClient` 与 OIDC 登录防护（6A）；方言与查询操作符 SSOT（6B/6C）；OAuth 前缀约束（6C）；`datasource/registry.go` 内聚拆分与驱动列表去重（6D/6F）；无用 shadcn 脚手架清理与表单控件归一（6E）；`WebhookHost` 复用（6F） |
| 保留差异 | `datasource.driverKind` 仍区分 `starrocks`/`doris` 与 `mysql`（无事务语义差异）；`web/src/components/ui.tsx` 作为语义组件层继续包裹实际使用的 `ui/card`、`ui/badge`、`ui/button`、`ui/dialog`、`ui/sheet`、`ui/sidebar`、`ui/tooltip` 等基础原语；`ui.tsx` 中的 `btnSuccessCls`/`TabVariant`/`TabSize` 为文件内部复用，予以保留 |
| 待确认（需产品/架构决策） | Python 变换沙箱是否替换为纯 Go 嵌入式引擎（如 Starlark/CEL/零 IO WASM）或独立无网 Sidecar；OAuth DCR 客户端/授权码/Consent 与 OIDC `state` 是否迁移至 `store`（SQLite/PG）以支持无粘性多副本；T-SQL / Oracle / Trino 是否引入原生方言解析器替代 `pg_query` 借用；多租户/工作区隔离；SCIM 用户目录同步与主动会话吊销 |
| 环境待复验 | 独立 PostgreSQL 16、SQL Server、Oracle、ClickHouse、Trino、Vault/AWS KMS 容器化回归与 Linux 资源限制测试需在对应 CI/环境执行 |

## 代码指标与验证记录

相对 `main`（`f8911a1`）的 6 个代码提交（`6cd970a`）：`36 files changed, 943 insertions(+), 1194 deletions(-)`（净减 **251** 行，同时新增了多项可执行架构约束与单元测试）。

| 检查项 | 结果 |
| --- | --- |
| `gofmt -l cmd internal` | 通过（无输出） |
| `CGO_ENABLED=0 go vet ./...` | 通过 |
| `CGO_ENABLED=0 go test -count=1 ./...` | 通过（全部包 ok） |
| `npm --prefix web run typecheck` | 通过 |
| `npm --prefix web test` | 通过（19 个文件、95 项测试，含新增方言与 no-orphan-ui 约束） |
| `npm --prefix web run build` | 通过（`web/dist` 零 `.map` 文件） |
| `node --test sdk/typescript/bastionsql.test.ts` | 通过（10/10） |
| `python -B -m unittest discover -s sdk/python -p "test_*.py" -v` | 通过（10/10） |
| 静态二进制构建（`CGO_ENABLED=0 go build -trimpath -ldflags="-s -w"`） | 通过：`68,499,968` 字节（`65.33 MB`），低于 CI `72 MB` 上限 |
