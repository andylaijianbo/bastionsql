# BastionSQL Go + React 全栈架构与实施计划（权威规范 Spec Rev 1.2）

> **文档状态**：本文档（`docs/plans/bastionsql-go-v1-plan.md` · **Spec Rev 1.2**）为 **BastionSQL `v1.0` Go + React 全栈重构版本**的唯一现行权威架构与实施计划（原早期 Node.js 发版草案已归档至 [`docs/plans/archive/bastionsql-open-source-launch-plan.md`](archive/bastionsql-open-source-launch-plan.md)）。原 Node.js 原型分支 `master` 先固化基线标签（如 `baseline-node-freeze`）作为行为与安全不变量对照基线（Invariant Baseline），所有新开发在独立分支 `go-v1` 上推进。  
> **版本命名约定（消除歧义）**：**`Spec Rev 1.2`** 专指本架构与实施规范文档的修订版本号；**`BastionSQL v1.0`** 与 **`BastionSQL v1.1`** 专指产品发布里程碑版本（本计划交付 `v1.0`，高阶扩展功能划归产品 `v1.1`）。  
> **Spec Rev 1.2 核心升级要点（在 Rev 1.1 基础上封口 P0/P1/P2 审查发现）**：
> 1. **三态租约写幂等状态机（修复跨库并发穿透与崩溃未决窗口）**：摒弃旧 Node 串行 `get -> write -> set` 模式，在元数据存储用唯一键 `(datasource_id, api_id, idempotency_key)` 实施 `IN_FLIGHT`（含 `request_fingerprint` 与租约）-> `COMPLETED` / `UNCERTAIN` 状态机；当业务库 `COMMIT` 后、账本落库前发生崩溃，重放严格 **Fail-Closed（`409 BASTION_IDEMPOTENCY_UNCERTAIN`）拒绝重跑业务 SQL**，在无跨库 2PC 前提下保证业务表至多变更 1 次；
> 2. **下沉双面共享执行内核 `internal/engine` 并消除循环依赖**：将数据源连接池（含连接级 DNS IP Pinning）、Executor SPI、5 大护栏与跨实例限流从 `dataplane` 抽离为 `internal/engine`，同时支撑数据面（`/svc/*`、`/svc/_catalog`、`/mcp`）与控制面（`/mcp-author` 探查/调试、数据源探活、CodeMirror 补全、双通道可重复验收）；`internal/governance` 通过 `AcceptanceChannelRunner` 接口注入调用消费面，杜绝 Go `import cycle`；
> 3. **补齐一等公民 `sqlite` 业务数据源适配器与 M0 `bastionsql demo` 骨架**：在 `internal/engine` 中为嵌入式 Demo/本地测试提供原生 `sqlite` 数据源适配器（`PRAGMA query_only = ON`、`sqlite_master`/`PRAGMA table_info`、`QueryContext` 超时控制及 SQLite `RETURNING`），并在 M0 先行交付免配置 `bastionsql demo` 启动壳以闭环空目录实机验证；
> 4. **SQL `:param` 词法扫描重写 + `wazero` 有界实例池**：`internal/kernel/sqlast` 先经词法扫描器（识别 `'...'`、`E'...'`、`$$...$$`、嵌套 `/* */` 及 `::type` 类型转换）将 `:param` 重写为 `$1`（PG）或 `?`（MySQL/SQLite）后再送入 `wasilibs/go-pgquery` / `tidb/parser`，并为 `go-pgquery` 配置启动预编译缓存与并发安全的有界 WASM 模块池；
> 5. **`distroless` 原生 `bastionsql healthcheck` 探针 + 真实构建裁剪与体积口径**：CLI 新增 `bastionsql healthcheck` 解决 `distroless` 无 Shell/`curl` 探活问题；统一生产构建参数 `-trimpath -ldflags="-s -w"` 且排除前端 `.map`，修正体积口径为单二进制 `<= 48MB`、`distroless` 镜像解压态 `<= 55MB`（压缩拉取约 `18-22MB`）；
> 6. **补全 4 处 `//go:embed`、修正元数据 Store 方言、拆分 `M2a/M2b` 契约先行 10 周路线图**：统一声明 `web/embed.go`、`internal/store/migrations/embed.go`、`config/embed.go`、`docs/adr/embed.go` 及 `io/fs.FS` 策略加载器；修正元数据 Store 仅为 **PG 16 + SQLite**（移除误写的 MySQL 元数据 Schema）；明确 `master` 作为语义不变量基线（非零改动脚本复用），将过载的 M2 拆为 `M2a`（执行内核 + 数据面）与 `M2b`（`/api/v1` OpenAPI 契约先行 + 治理发布流 + `/mcp-author`），总工期收敛为稳健的 **10 周**。

- **项目定位**：面向 AI Agent 与企业应用团队的 **纯 Go 单二进制受控 SQL-to-API & MCP 网关**（The Governed SQL-to-API & MCP Gateway for AI Agents）。

---

## 一、已锁定的 12 项核心架构决策

| 维度 | 最终决策 | 核心考量 |
|---|---|---|
| **1. 项目与包名** | **`BastionSQL`** / `bastionsql`（Apache-2.0） | 安全堡垒机品牌心智强、GitHub/npm 干净、企业法务零阻力 |
| **2. 语言与受众** | 全球开源 + 中英双语（自动识别 + 一键切换） | 英文主 README + 中文 README + React 工作台 `i18next` 全量双语 |
| **3. 演进分支策略** | 先在 `master` 归档旧草案并固化 `baseline-node-freeze` 标签，再切出 `go-v1` | 因路径/错误码/凭据前缀/UI 全面焕新，`master` 作为**行为与安全不变量对照基线（Invariant Baseline）**而非零改动复用旧 JS 测试脚本 |
| **4. CGO、体积与跨平台** | **发布构建 `CGO_ENABLED=0 -trimpath -ldflags="-s -w"`（Go 1.24+，Vite 禁用生产 `.map`）** | 跨平台单静态二进制 **`<= 48MB`**，`gcr.io/distroless/static-debian12:nonroot` 镜像解压态 **`<= 55MB`**（Registry 压缩约 `18-22MB`）；CI 独立任务启用 `CGO_ENABLED=1 go test -race ./...` |
| **5. SQL 解析、存储与数据源驱动** | **词法 + AST**：`:param` 词法扫描器 + `wasilibs/go-pgquery`（有界 WASM 池）+ `pingcap/tidb/pkg/parser`<br/>**Store**：`pgx/v5`（PG 16）+ `modernc.org/sqlite`（WAL）<br/>**DataSource**：`pgx/v5` + `go-sql-driver/mysql` + `modernc.org/sqlite`（Demo/本地测试） | 100% 真实 PG/MySQL 语法校验与查询执行，`:param` 重写为 `$1`/`?`，`sqlite` 作为一等公民数据源驱动闭环嵌入式 Demo |
| **6. 前端重构技术栈** | **React 19 + TypeScript + Vite + Tailwind v4 + shadcn/ui + TanStack Query + CodeMirror 6 + `i18next` + `openapi-typescript`** | 对齐控制面 OpenAPI 契约强类型生成 `schema.d.ts`，禁用生产 sourcemap 后由 `web/embed.go` 内嵌单二进制 |
| **7. 协议与命名统一** | 全面焕新为 **`BastionSQL` / `BASTION_*` / `bsql_*`** | 尚未正式发版，彻底摆脱 `dataapi` / `SQLAPI_*` 历史包袱 |
| **8. 控制面接口** | 全新 OpenAPI-First RESTful `/api/v1/*` + `/auth/*` + `/mcp-author` + SSE `/api/v1/events` + WebUI `/` | 仅 `--role=control\|all` 挂载；分面部署时控制面亦需具备目标数据源网络出口与密钥环解密权限，以支撑探活、Schema 探查、Debug Run 与可重复验收 |
| **9. 数据面接口** | `/svc/*` + `/svc/_catalog` + `/svc/_openapi` + `/mcp` | 仅 `--role=data\|all` 挂载，物理不挂载 `/api/v1/*` 与 `/mcp-author`，专注安全查询与 MCP 执行 |
| **10. Schema 与配置** | 全新 Go-native **PostgreSQL 16 / SQLite** 元数据 Schema + 4 处标准 `embed.go` + `bastion.yaml` + `BASTION_*` | 明确元数据 Store 仅支持 PG 16 与 SQLite（无 MySQL 元数据表），结构清晰无历史兼容包袱 |
| **11. Go 工程风格** | **标准库极简派**（`net/http` + `chi` + `slog` + `cobra` + 原生 `database/sql` & `pgx/v5` + `libopenapi` + 接口反转） | 零重型 ORM 魔法、透明可控、`internal/app` 组合根注入接口杜绝 Go 循环依赖 |
| **12. 版本与排期切分** | **10 周交付 `BastionSQL v1.0` 核心治理全集**；LDAP/飞书/企微/`python-transform`/CEL 行策略划归 **`BastionSQL v1.1`** | 包含 M0 嵌入验证、M1 Go/No-Go 复核关口与 `M2a/M2b` 契约先行拆分，稳健交付可商用 `v1.0` |

### `BastionSQL v1.0` 与 `BastionSQL v1.1` 产品能力边界清单

| 能力域 | `BastionSQL v1.0`（本计划 10 周交付） | `BastionSQL v1.1`（后续产品迭代） |
|---|---|---|
| **执行引擎 SPI (`internal/engine`)** | `sql-read`（PG/MySQL + Demo SQLite）、`sql-write`（dry-run / 三态租约幂等 / `bsql_wtk_*` 审批单）、`http-upstream`（`DialContext` DNS IP Pinning 防 SSRF） | `python-transform`（隔离沙箱） |
| **治理与发布** | 编辑锁、非自审审批、`io/fs.FS` YAML 策略引擎 + ADR `0031`、相容性判定、`AcceptanceChannelRunner` HTTP+MCP 验收门禁、不可变版本与回滚 | — |
| **运行护栏与集群限流** | 字段拒绝/脱敏、Keyset 游标分页、字节预算、PG 共享 `rateLimitPerMin` 与防爆破限流、多副本兼容 `LoopBreaker`、**OBO 部门/区域行级隔离** | 动态 CEL 表达式行级策略 |
| **双 MCP 与目录** | `/mcp`（渐进式发现 `bastion_*` + Resources）、`/mcp-author`（仅控制面，6 个 `bastion_author_*` 只读探查/校验/调试/提案/影响分析工具）、`/svc/_catalog`、OpenAPI 3.1 + `libopenapi` 校验 | — |
| **认证、密钥与运维工具** | 本地账户、`bsql_a_*` / `bsql_c_*`、Cookie Session + CSRF、CLI 设备码、AES-256-GCM 密钥轮换（`key rotate`）、HMAC 哈希链审计 + Checkpoint、SQLite->PG 迁库与备份恢复（`store migrate\|backup\|restore`）、`bastionsql healthcheck` | LDAP/LDAPS、飞书、企业微信 |
| **部署与可观测** | 单节点、`--role=all\|control\|data` 双面分离、PG `LISTEN/NOTIFY`、Helm Chart、`distroless` 原生探活、W3C `traceparent` + OTLP-HTTP | Prometheus Operator 高级告警模板 |

---

## 二、全新统一命名与协议规范

| 旧 Node 原型标识符 | 新 BastionSQL Go `v1.0` 规范 |
|---|---|
| 配置与环境变量 `DATAAPI_*` | `bastion.yaml` + `BASTION_*`（`BASTION_STORE_PG_URL`、`BASTION_SECRET_KEY`、`BASTION_PARAM_HASH_KEY`、`BASTION_CONFIG`） |
| Author Token | `bsql_a_<prefix>_<secret>`（SHA-256 哈希落库，永不明文持久化） |
| Consumer Credential | `bsql_c_<prefix>_<secret>`（`/svc/*` 与 `/mcp` 专用，控制面 `/mcp-author` 显式拒绝） |
| 批量写入审批单 | `bsql_wtk_<id>` |
| 错误码体系 | `BASTION_UNAUTHENTICATED`、`BASTION_FORBIDDEN`、`BASTION_NOT_FOUND`、`BASTION_VALIDATION_FAILED`、`BASTION_SQL_REJECTED`、`BASTION_TIMEOUT`、`BASTION_RATE_LIMITED`、`BASTION_LOCK_HELD`、`BASTION_FIELD_DENIED`、`BASTION_OBO_REQUIRED`、`BASTION_APPROVAL_STALE`、`BASTION_COMPATIBILITY_BLOCKED`、`BASTION_ACCEPTANCE_FAILED`、`BASTION_LOOP_DETECTED`、`BASTION_WRITE_APPROVAL_REQUIRED`、`BASTION_IDEMPOTENCY_IN_PROGRESS`、`BASTION_IDEMPOTENCY_UNCERTAIN` |
| Consumer MCP (`/mcp`) | `bastion_discover_apis`、`bastion_describe_api`、`bastion_invoke_api`（及 `bastion://catalog/summary`、`bastion://apis/{apiId}/contract`） |
| Authoring MCP (`/mcp-author`) | 6 个安全工具：`bastion_author_list_datasources`、`bastion_author_inspect_schema`、`bastion_author_validate_definition`、`bastion_author_debug_api`、`bastion_author_propose_candidate`、`bastion_author_get_candidate_impact`（严禁暴露/调用 approve/activate/rollback） |
| CLI 二进制入口 | `bastionsql`（`demo` / `server start` / `server bootstrap` / `healthcheck` / `sync` / `key rotate` / `store migrate\|backup\|restore` / `audit verify`） |

---

## 三、系统总体架构与目录结构（双面共享 `internal/engine` 与 4 处 `//go:embed`）

```mermaid
flowchart TB
  subgraph Clients["接入与交互端"]
    WebUI["React 19 工作台<br/>(web/embed.go -> web/dist)"]
    CLI["bastionsql CLI<br/>& Authoring Agent"]
    Agent["AI Agents / 应用<br/>(Claude / Cursor / Dify / LangGraph)"]
  end

  subgraph Binary["BastionSQL 单静态二进制 (发布构建 CGO_ENABLED=0 -trimpath -ldflags=-s -w · Go 1.24+)"]
    Ops["Ops Surface (始终挂载)<br/>/healthz / /readyz / /metrics"]
    Control["Control Plane (--role=control or all)<br/>/api/v1/* / /auth/* / /mcp-author / SSE / WebUI"]
    Data["Data Plane (--role=data or all)<br/>/svc/* / /svc/_catalog / /svc/_openapi / /mcp<br/>O(1) EventBus 路由缓存 (无 /mcp-author 与 /api/v1/*)"]
    Gov["Kernel & Governance<br/>sqlast (:param Lexer + PG WASM Pool + TiDB Parser)<br/>CapabilityIR / libopenapi / Policy(fs.FS) / Compatibility / Acceptance"]
    Engine["Shared Runtime Engine (internal/engine)<br/>DataSource Pool (PG / MySQL / Demo SQLite + DialContext IP Pinning)<br/>Executor SPI (sql-read / sql-write 3-State Idem / http-upstream)<br/>Guardrails (OBO / Masking / Keyset / Budget / LoopBreaker / RateLimit)"]
    Obs["Observability<br/>slog / W3C traceparent / OTLP-HTTP"]
  end

  subgraph Storage["元数据存储层 & 外部业务数据源"]
    PG["PostgreSQL 16 (pgx/v5)<br/>+ LISTEN/NOTIFY EventBus + AES-GCM 信封加密 + HMAC 审计链"]
    SQLite["SQLite (modernc.org/sqlite)<br/>零配置单机元数据 / 60s 交互式 Demo"]
    ExtDB["External Business DataSources<br/>(PostgreSQL 16 / MySQL 8.4 / Upstream HTTP)"]
  end

  WebUI --> Control
  CLI --> Control
  Agent --> Data
  Control --> Gov
  Control --> Engine
  Data --> Gov
  Data --> Engine
  Gov --> PG
  Gov --> SQLite
  Engine --> PG
  Engine --> SQLite
  Engine --> ExtDB
```

### 4 处强制 `//go:embed` 包边界声明

> **Go `//go:embed` 规则约束**：Go 禁止 `..` 父目录嵌入路径，因此 4 类嵌入式资产必须在各自所在包目录声明 `embed.go` 并导出 `embed.FS` 供 `cmd/bastionsql` 与 `internal/governance` 通过 `io/fs.FS` 统一读取：
> 1. `web/embed.go`（`package web`）：`//go:embed all:dist` -> `var Assets embed.FS`
> 2. `internal/store/migrations/embed.go`（`package migrations`）：`//go:embed postgres/*.sql sqlite/*.sql` -> `var FS embed.FS`
> 3. `config/embed.go`（`package configassets`）：`//go:embed approval-policy.yaml` -> `var FS embed.FS`
> 4. `docs/adr/embed.go`（`package adrassets`）：`//go:embed 0031-*.md` -> `var FS embed.FS`

### 仓库目标目录布局（`go-v1` 分支）

```text
bastionsql/
├── cmd/bastionsql/main.go               # 总入口：组合 CLI、注入 4 处 embed.FS
├── go.mod / go.sum
├── api/
│   └── openapi/control-v1.yaml          # 控制面 /api/v1/* OpenAPI 单一契约源 (M2b 先行冻结)
├── config/
│   ├── approval-policy.yaml             # 仓库默认审批策略 (引用 adr: "0031")
│   └── embed.go                         # package configassets: //go:embed approval-policy.yaml
├── docs/
│   ├── adr/
│   │   ├── embed.go                     # package adrassets: //go:embed 0031-*.md
│   │   └── 0031-*.md
│   ├── guides/integrations*.md
│   ├── assets/*.png
│   └── archive/                         # 归档原型文档 (PRD.md, design-qa.md)
├── web/
│   ├── embed.go                         # package web: //go:embed all:dist
│   ├── package.json / vite.config.ts    # 构建禁用生产 .map (sourcemap: false)
│   ├── src/                             # React 19 + TS + Tailwind v4 + shadcn/ui + TanStack Query + CodeMirror 6 + i18next
│   │   └── api/schema.d.ts              # openapi-typescript 由 control-v1.yaml 生成
│   └── dist/                            # Vite 构建产物 (被 web/embed.go 直接内嵌)
├── internal/
│   ├── app/                             # 组合根：装配 Store/Engine/Gov/Surfaces，注入 AcceptanceChannelRunner 消除循环依赖
│   ├── cli/                             # cobra: demo, server start/bootstrap, healthcheck, sync, key rotate, store migrate|backup|restore, audit verify
│   ├── config/                          # bastion.yaml + BASTION_* 解析与强校验 (fail-closed)
│   ├── kernel/
│   │   ├── sqlast/                      # :param 词法扫描重写($1/?) + wasilibs/go-pgquery 有界 WASM 池 + tidb/pkg/parser + AST LRU
│   │   ├── params/                      # 类型/来源/正则表达式 SafeRe2 校验
│   │   ├── risk/                        # 风险分级与强制审批触发判定
│   │   ├── bundle/                      # 本地 Workspace API Bundle 读写 (供 sync 子命令)
│   │   ├── errors/                      # BASTION_* 结构化错误与自愈提示
│   │   └── hash/                        # 规范化 JSON Hash & HMAC-SHA256
│   ├── contract/                        # CapabilityIR 单一事实源、JSON Schema、OpenAPI 3.1 + libopenapi 校验、MCP 投影
│   ├── store/
│   │   ├── migrations/
│   │   │   ├── embed.go                 # //go:embed postgres/*.sql sqlite/*.sql
│   │   │   ├── postgres/*.sql           # 含 write_idempotency 三态租约表
│   │   │   └── sqlite/*.sql
│   │   ├── postgres/                    # pgxpool + LISTEN/NOTIFY EventBus + 共享限流/锁
│   │   ├── sqlite/                      # modernc.org/sqlite + WAL 单机协调
│   │   ├── idempotency/                 # 三态租约写幂等账本 (IN_FLIGHT -> COMPLETED / UNCERTAIN)
│   │   ├── crypto/                      # AES-256-GCM 版本化信封加密 & KeyRing 轮换
│   │   └── audit/                       # HMAC 哈希链账本 + 外部 Checkpoint 校验
│   ├── governance/                      # 编辑锁、io/fs.FS 策略引擎 + ADR 0031 校验、非自审发布、相容性判定、AcceptanceChannelRunner 验收、写审批单
│   ├── engine/                          # 双面共享运行时引擎 (Control 与 Data 共用)
│   │   ├── datasource/                  # PG / MySQL / Demo SQLite 池化 + 连接级 DialContext DNS IP Pinning
│   │   ├── executor/                    # SPI Registry: sql-read, sql-write (dry-run + 三态幂等), http-upstream (SSRF 防护)
│   │   ├── guardrails/                  # Masking, Keyset 游标分页, ByteBudget, LoopBreaker, OBO RowScope
│   │   └── ratelimit/                   # PG 共享 / 单机内存 rateLimitPerMin 与认证防爆破限流
│   ├── surface/
│   │   ├── httpcontrol/                 # 控制面: /api/v1/* + /auth/* + /api/v1/events (SSE) + CSRF + RBAC
│   │   ├── mcpauthor/                   # 控制面: /mcp-author (6 个只读探查/校验/调试/提案/影响分析工具，严禁消费凭据与审批上线)
│   │   ├── httpconsumer/                # 数据面: /svc/* + /svc/_catalog + /svc/_openapi + O(1) EventBus 失效路由缓存
│   │   ├── mcpconsumer/                 # 数据面: /mcp (Streamable HTTP 2026-07-28 ~ 2024-11-05)
│   │   ├── ops/                         # 始终挂载: /healthz + /readyz + Prometheus /metrics
│   │   └── webui/                       # 从 web.Assets 提供 SPA 与静态 JS/CSS
│   ├── observability/                   # slog JSON, W3C traceparent, 有界无阻塞 OTLP-HTTP 导出器
│   └── demo/                            # 60s 嵌入式 SQLite Demo (含 demo-orders-reader 最小权限对比 + Alice/Bob)
├── deploy/                              # 多阶段 distroless Dockerfile (HEALTHCHECK 调用 /bastionsql healthcheck), docker-compose.demo.yml, helm/
└── .goreleaser.yaml / .github/workflows/ci.yml
```

---

## 四、10 周分阶段实施路线图（`M0 -> M1 (Go/No-Go) -> M2a -> M2b -> M3 -> M4 -> M5`）

### M0：环境、基线冻结、4 处嵌入骨架与空目录 `bastionsql demo` 实机验证（前置条件 + 2 天）
- **开发机前置安装与分支冻结**：在本机安装 **Go 1.24+**（目前 `go=not_installed`），确认 Node 22 / npm 就绪；在 `master` 归档旧草案并固化基线标签后切出 `go-v1`。
- **脚手架与 4 处嵌入边界**：初始化 `go.mod`、`web/`、全部 4 处 `embed.go`（`web/embed.go`、`internal/store/migrations/embed.go`、`config/embed.go`、`docs/adr/embed.go`）、最小免配置 `bastionsql demo` 启动壳（临时密钥 + SQLite 内存库 + `/healthz` + `/readyz` + WebUI 静态托管 + `io/fs.FS` 策略/ADR `0031` 校验）、`bastionsql healthcheck` 子命令及双任务 CI 骨架：
  - **Build 任务**：显式 `CGO_ENABLED=0` + `-trimpath -ldflags="-s -w"`（Vite `sourcemap: false`）；
  - **Race/Test 任务**：显式 `CGO_ENABLED=1`（专用于运行 `go test -race ./...`）。
- **M0 硬性退出门禁**：
  - 从干净检出依次执行 `npm --prefix web run build` 和 `CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bastionsql ./cmd/bastionsql`；
  - 将生成的可执行文件**单独复制到仓库外完全空的临时目录**并启动 `./bastionsql demo`；
  - 验证内嵌 `config/approval-policy.yaml` + ADR `0031` 校验通过，且真实浏览器打开 `/` 与全部内嵌 `.js`/`.css` 均返回 `200`、控制台零 `404`/MIME 错误。

### M1：Kernel、词法+双引擎 SQL AST、双元数据存储与 Go/No-Go 复核关口（第 1–2 周）
- 实现 `internal/kernel/sqlast`（识别 `'...'`/`E'...'`/`$$...$$`/嵌套注释/`::type` 的 `:param` 词法扫描重写器 + `wasilibs/go-pgquery` 启动预编译与并发安全有界 WASM 模块池 + `pingcap/tidb/pkg/parser` + 副作用/写锁/多语句校验 + LRU 缓存）、`internal/contract`（`CapabilityIR` + OpenAPI 3.1 + `libopenapi` 严格校验）。
- 实现 `internal/store`（`pgx/v5` PG 16 + `LISTEN/NOTIFY`、`modernc.org/sqlite` WAL、AES-256-GCM 密钥轮换、HMAC 审计链）及 `internal/engine` 数据源池（PG/MySQL/Demo SQLite 一等适配器 + 连接级 `DialContext` DNS IP Pinning）与 `sql-read` 执行器。
- **M1 Go/No-Go 工期与收益复核关口（第 2 周末）**：
  1. 实测 `CGO_ENABLED=0 -trimpath -ldflags="-s -w"` 下 `linux/amd64`、`darwin/arm64`、`windows/amd64` 实际二进制体积（目标 `<= 48MB`）；
  2. 验证独立空目录启动 `./bastionsql demo`（含 WASM 预热与嵌入迁移建表）冷启动耗时，并在 `CGO_ENABLED=1 go test -race` 下压测 WASM 实例池零竞态；
  3. 跑通真实 **PostgreSQL 16**、**MySQL 8.4** 与嵌入式 **SQLite** 的 `:param` 参数化受控只读查询与 AST 拒绝矩阵。

### M2a：双面共享执行内核、三态租约写幂等、5 大护栏与数据面（第 3–4 周）
- 实现完整 `sql-write`（`mode=dry-run` EXPLAIN 行估算、强制 `idempotencyKey`、跨实例唯一键 `IN_FLIGHT -> COMPLETED / UNCERTAIN` 三态租约幂等账本、`bsql_wtk_*` 批量阈值校验）与 `http-upstream`（`DialContext` DNS IP Pinning 防 SSRF）。
- 实现 5 大护栏（字段拒绝/脱敏、HMAC 绑定版本 SQL Keyset 分页、响应字节预算、多副本兼容 `LoopBreaker`、**OBO 部门/区域行隔离**）及 PG 共享/单机内存双适配 `rateLimitPerMin` 与防爆破限流。
- 实现数据面（`--role=data|all`：`/svc/*`、`/svc/_catalog`、`/svc/_openapi`、`/mcp` Streamable HTTP `2026-07-28 ~ 2024-11-05`、O(1) EventBus 路由缓存）与 W3C `traceparent` / OTLP-HTTP。

### M2b：契约先行控制面 `/api/v1/*`、治理发布流与 `/mcp-author`（第 5–6 周）
- **OpenAPI 契约先行**：冻结 `api/openapi/control-v1.yaml`，通过 `openapi-typescript` 生成前端 `web/src/api/schema.d.ts` 锁定前后端强类型边界。
- 实现身份与团队隔离（`bsql_a_*`、`bsql_c_*`、Session Cookie + CSRF、CLI 设备码）、`io/fs.FS` YAML 策略引擎 + ADR `0031` 校验、编辑锁、非自审审批、相容性分级、通过 `AcceptanceChannelRunner` 接口注入解耦的 HTTP+MCP 双通道可重复验收、批量写入审批单（`bsql_wtk_*`）签发。
- 实现控制面（`--role=control|all`：`/api/v1/*`、`/auth/*`、6 工具 `/mcp-author`、SSE `/api/v1/events`）及 CLI 运维命令（`sync` + `internal/kernel/bundle`、`key rotate`、`store migrate|backup|restore`、`audit verify`）。
- **退出门禁**：控制面/数据面物理分离测试全绿；官方 Node & Python MCP SDK 针对 Go `/mcp` 与 `/mcp-author` 互操作测试全绿。

### M3：现代化 React 19 双语工作台与完整 `bastionsql demo`（第 7–8 周）
- 基于强类型 `/api/v1` 客户端实现 EN/中文自动识别与一键切换（`#langToggleBtn` 在英文显示 `"中文"`、中文显示 `"EN"`），完整页面涵盖工作台首页、CodeMirror 6 SQL Studio（表/列自动补全）、HTTP+MCP Playground、可重复验收编辑器、发布 Diff / 相容性 / 写审批单、数据源 CRUD、消费端与最小字段授权绑定 CRUD（含环境隔离 `dev`/`test`/`prod` 配置）、调用统计与审计流。
- 完善 `internal/demo`（Zero-Config SQLite 业务数据源）：预置 4 个代表性 API，内置全量权限 `demo-ai-assistant`、最小权限对比消费端 **`demo-orders-reader`**（仅绑定 `prod` 的 `commerce-orders`）与 OBO 用户 Alice（`sales / cn-east`）、Bob（`finance / us-west`）。

### M4：全量不变量交叉验证、PG 三态写幂等故障注入与基准测试（第 9 周）
- 按 `master` 冻结基线的安全/治理不变量清单完成 Go 全量集成验证：
  - **PostgreSQL 16 真实多实例并发、重启重放与崩溃未决（`UNCERTAIN`）故障注入实测**；
  - **MySQL 8.4 + TLS 安全、DNS Rebinding IP Pinning 与执行测试**；
  - **Playwright 全量 EN / 中文 E2E 套件**（严格仅对 UI Chrome 元素做零中文校验，排除 `#langToggleBtn` 与用户自建 API/SQL/返回数据）；
  - `CGO_ENABLED=1 go test -race ./...`、`govulncheck ./...` 与 `go test -bench`。

### M5：开源分发、`distroless` 原生健康探针 CI 容器门禁与双语发布包（第 10 周）
- GoReleaser 多平台发布、`gcr.io/distroless/static-debian12:nonroot` `deploy/Dockerfile`（`HEALTHCHECK ["CMD", "/bastionsql", "healthcheck", "--url", "http://127.0.0.1:4174/readyz"]`）、`deploy/docker-compose.demo.yml` 与 Helm Chart。
- CI `container` 任务除测试生产镜像外，强制实测 `docker compose -f deploy/docker-compose.demo.yml up -d --build` 并核查镜像解压体积 `<= 55MB`。
- 输出双语 `README.md` / `README.zh-CN.md`、实机截图 `docs/assets/*.png`、竞品对比表、防静态 OBO 令牌误配的 `docs/guides/integrations*.md`，归档旧原型文档至 `docs/archive/`。

---

## 五、发布阻塞级验收清单（Release Gates — 必须逐项实测通过）

1. **纯净裁剪构建与 `-race` 竞态检测分离**
   - 发布构建严格使用 `CGO_ENABLED=0 -trimpath -ldflags="-s -w"` 且前端零 `.map` 产物，单二进制体积 **`<= 48MB`**；
   - 竞态检测使用独立 CI Job（`CGO_ENABLED=1 go test -race ./...`）全绿通过（包含 `go-pgquery` WASM 并发池压测）。
2. **独立空目录单二进制 `./bastionsql demo` 启动与 4 处内嵌资产实测（M0 + M5）**
   - 将编译产物（仅二进制文件）移入仓库外全新空目录启动 `./bastionsql demo`；
   - 浏览器验证工作台 `/` 与全部内嵌 `.js` / `.css` 资源均 `200` 加载成功；
   - 验证经 `io/fs.FS` 加载的内嵌迁移 SQL、随包 `config/approval-policy.yaml` 与随包 ADR `0031` 均校验通过。
3. **双面物理隔离、控制面探查闭环与 `/mcp-author` 权限隔离实测**
   - 分别启动 `--role=data` 与 `--role=control` 节点；
   - 验证 `--role=data` 访问 `/mcp-author` 与 `/api/v1/*` **返回 `404`**；`--role=control` 访问 `/svc/*` 与 `/mcp` **返回 `404`**；
   - 验证 `--role=control` 使用消费者凭据 `bsql_c_*` 访问 `/mcp-author` **返回 `401/403` 拒绝**，使用研发凭据 `bsql_a_*` 可正常执行 Schema 探查、Debug Run、提案与影响分析，且严禁批准/激活/回滚。
4. **消费端最小授权边界、OpenAPI 裁剪与环境隔离实测**
   - **`demo-orders-reader`（仅授权 `prod` 的 `/v1/orders`）**：
     - 调用 `GET /svc/_openapi` 返回 `200` 及经 `libopenapi` 校验通过的 OpenAPI 3.1，其 `paths` **包含 `/v1/orders`** 且 **严格排除 `/v1/customers`、`/v1/regional-orders`、`/v1/inventory/restock`**；
     - 携带 Alice 有效 `X-Delegated-User-Token` 调用 `GET /svc/v1/regional-orders` **仍被拒绝（`403 BASTION_FORBIDDEN`）**。
   - **环境隔离**：注册仅绑定 `test` 环境的消费端调用同一 API 的 `prod` 环境，**被明确拒绝（`403`）**。
5. **OBO 行级隔离正反实测（使用 `demo-ai-assistant`）**
   - 调用 `GET /svc/v1/regional-orders`：
     - 携带 Alice 的 `X-Delegated-User-Token` 仅返回 `sales / cn-east` 行；
     - 携带 Bob 的 `X-Delegated-User-Token` 仅返回 `finance / us-west` 行；
     - **不传 `X-Delegated-User-Token` 时返回 `401 BASTION_OBO_REQUIRED` 拒绝**。
6. **PostgreSQL 16 实库受控写入三态幂等唯一变更证明（3 场景全覆盖）**
   - **6a 双实例真并发竞争**：启动两个共享同一 PostgreSQL 16 的 Go 服务实例，对同一笔已审批 `sql-write`（同 `idempotencyKey` + 同 `bsql_wtk_*` 审批单）同时发起并发请求 -> **直接查询 PostgreSQL 业务表，确认仅变更 1 次**（竞争请求被 `IN_FLIGHT` 拦截），且审计记录可查；
   - **6b 提交后重启重放**：实例 A 执行首次写入并在 PostgreSQL 业务库及元数据账本均提交成功后，重启进程并向实例 B 重放同一 `idempotencyKey` -> 返回 `200`（`replayed: true`），**直接查询 PostgreSQL 业务表确认仍仅发生 1 次变更**；
   - **6c 业务库 `COMMIT` 后、账本落库前崩溃注入（In-Doubt Fail-Closed）**：通过故障注入模拟“业务库已提交但元数据幂等账本尚未更新为 `COMPLETED`”的跨库崩溃窗口，待租约过期或重启后重放同一 `idempotencyKey` -> 服务端**严格 Fail-Closed 拒绝重跑写 SQL 并返回 `409 BASTION_IDEMPOTENCY_UNCERTAIN`**，**直接查询 PostgreSQL 业务表确认仍仅发生 1 次变更**，并在审计链记录未决告警轨迹。
7. **`distroless` Docker Compose Demo CI 容器原生探活与端到端实测**
   - CI `container` 任务执行 `docker compose -f deploy/docker-compose.demo.yml up -d --build`，验证镜像解压体积 `<= 55MB`；
   - 通过内置 `["CMD", "/bastionsql", "healthcheck", ...]` 探针使容器状态达到 **`healthy`**；
   - 从宿主机验证：工作台 `/` 返回含 `BastionSQL`、消费端 `demo-ai-assistant` 调用 `GET /svc/v1/orders?status=paid` 返回 `200` 并返回预期已支付订单（含 `internal_margin` 隐藏验证）、受限消费端 `demo-orders-reader` 获取 `GET /svc/_openapi` 仅含 `/v1/orders` 且不含 `/v1/customers`。
8. **全量不变量、双数据库、双官方 SDK 与双语 UI 门禁**
   - PostgreSQL 16、MySQL 8.4+TLS 与 DNS Rebinding IP Pinning 集成测试全绿；
   - 官方 Node & Python MCP SDK 互操作测试针对 Go `/mcp` 与 `/mcp-author` 全绿；
   - `govulncheck ./...` 零高危漏洞，Playwright 中英文 E2E 全绿（`en-US` 下单独校验 `#langToggleBtn` 为 `"中文"`，UI Chrome 零中文残留排除 `#langToggleBtn` 与用户 SQL/API 名称/业务数据）。
