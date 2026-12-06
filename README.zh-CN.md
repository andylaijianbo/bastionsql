# BastionSQL

[English](./README.md) | **简体中文**

**面向 AI Agent 的受控 SQL-to-API 与双面 MCP 网关** —— 采用零 CGO 的 Go 1.27 单一静态二进制构建，内嵌 React 19 Workbench 工作台、WASM PostgreSQL + TiDB MySQL 语法树防火墙、跨实例 3 态幂等写锁与防篡改 HMAC 审计链。

---

## 系统架构

BastionSQL 将每一项 API 定义编译为统一真值源 **CapabilityIR**，同时驱动 **数据面 HTTP (`/svc/*`)**、**OpenAPI 3.1 (`/svc/_openapi`)**、**消费端 MCP (`/mcp`)** 与 **双通道自动验收**。支持单节点全功能（`--role=all`）或控制面/数据面分离部署（`--role=control` / `--role=data`），底层支持零配置 SQLite 与 PostgreSQL 16（`LISTEN/NOTIFY`）。

```mermaid
flowchart LR
  subgraph Control["控制面 (--role=control | all)"]
    UI["React 19 Workbench (CodeMirror 6)"]
    CTRL["HTTP /api/v1/* + /auth/* + SSE"]
    MCPA["AI 编排端 /mcp-author (仅 6 个安全工具)"]
    GOV["ADR-0031 风险策略 + 职责分离 + 互斥编辑锁"]
  end

  subgraph Data["数据面 (--role=data | all)"]
    HTTP["HTTP /svc/* + /svc/_openapi"]
    MCPC["消费端 MCP /mcp (渐进发现 / 直接工具 / 资源)"]
    AST["SQL AST 防火墙 (go-pgquery WASM + TiDB Parser)"]
    GRD["运行护栏 (脱敏/拒显、游标签名、OBO 行级隔离、3 态写幂等)"]
  end

  STORE[("元数据存储: SQLite / PostgreSQL 16\n(AES-256-GCM 密钥环 + HMAC 审计链)")]
  DB[("业务数据源: PG / MySQL / SQLite / HTTP\n(NetGuard IP 钉扎 + TLS/mTLS)")]

  UI --> CTRL --> GOV --> STORE
  MCPA --> GOV
  HTTP --> AST --> GRD --> DB
  MCPC --> AST
  STORE -. "PG LISTEN/NOTIFY O(1) 路由失效通知" .-> Data
```

---

## 快速体验（零配置交互 Demo）

构建前端并编译单一零 CGO 二进制，即可一键拉起内嵌 SQLite、演示业务表、4 个受控 API 与待审批候选版本：

```bash
npm --prefix web ci && npm --prefix web run build
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bastionsql ./cmd/bastionsql
./bastionsql demo --port 4174
```

浏览器访问 **http://127.0.0.1:4174** ：
- 控制台演示账号（密码均为 `demo`）：`admin`、`reviewer`、`author`、`alice`
- 消费方密钥：`bsql_c_demo_ai_assistant_01`
- 编排端令牌：`bsql_a_demo_author_01`
- Alice 委托用户令牌（`sales / cn-east`）：`bsql_a_demo_alice_01`

### 验证数据面 HTTP 调用与字段脱敏

```bash
curl -s "http://127.0.0.1:4174/svc/commerce/orders?env=prod&status=paid" \
  -H "Authorization: Bearer bsql_c_demo_ai_assistant_01"
```

---

## 工作台实景截图

| 控制面系统概览（EN） | API 编排台与实时调试（CodeMirror 6） | 审批治理队列（简体中文） |
|---|---|---|
| ![Overview EN](./docs/screenshots/workbench-overview-en.png) | ![Studio EN](./docs/screenshots/workbench-studio-en.png) | ![Governance ZH](./docs/screenshots/workbench-governance-zh.png) |

---

## 核心特性

- **真·单静态二进制**：零 CGO（构建产物约 `42.6 MB <= 48 MB` 上限），通过 `//go:embed` 编译打包 React 19 UI（零 sourcemap）、数据库迁移 SQL、`approval-policy.yaml` 与 ADR-0031。
- **SQL AST 安全防火墙**：`:param` 词法扫描 + 有界 `wasilibs/go-pgquery` WASM 解析池 + `tidb/pkg/parser` + 1024 LRU 缓存；严格拦截多语句、`FOR UPDATE` 锁表、`SELECT ... INTO`、写 CTE 与副作用函数（`pg_sleep`、`LOAD_FILE`）。
- **控制面与数据面严格隔离**：
  - 控制面（`/api/v1/*`、`/mcp-author`）仅接受人类登录 Cookie+CSRF 或 `bsql_a_*` 令牌，拒绝 `bsql_c_*`。
  - 数据面（`/svc/*`、`/mcp`）仅接受 `bsql_c_*` 消费凭据，拒绝 `bsql_a_*`。
- **AI 编排禁越权（`/mcp-author`）**：仅暴露 6 个安全编排与试跑/提议工具，拒绝 `approve`/`activate`/`rollback` 并返回 `BASTION_FORBIDDEN`。
- **企业级数据安全与可观测性**：字段脱敏与禁止读取拒止（`BASTION_FIELD_DENIED`）、OBO 行级租户过滤、HMAC 签名键集游标分页、跨实例 3 态写幂等锁、NetGuard 防 SSRF、TLS 1.2+/mTLS、AES-256-GCM 密钥轮换、Prometheus `/metrics` 与防篡改审计链。

---

## 常用 CLI 运维命令

```bash
bastionsql demo [--host 127.0.0.1 --port 4174]
bastionsql server [--role all|control|data --listen 0.0.0.0:4174 --store sqlite|postgresql --pg-url ...]
bastionsql healthcheck --url http://127.0.0.1:4174/readyz
bastionsql sync export --out bundle.json
bastionsql sync import --file bundle.json
bastionsql key rotate --new-key-id k2 --new-secret <secret>
bastionsql store migrate|backup|restore
bastionsql audit verify
```

---

## 基准性能与容器部署

在 Windows/amd64（`Intel Core i5-6300HQ`，`CGO_ENABLED=0 go test -bench=. -benchmem`）实测结果：

| 基准项 | 单次耗时 | 内存分配 |
|---|---|---|
| `BenchmarkSQLASTAnalyzeCacheHitPG` | **234.5 ns/op** | 1 alloc / 112 B |
| `BenchmarkSQLASTAnalyzeCacheHitMySQL` | **250.2 ns/op** | 1 alloc / 96 B |
| `BenchmarkSQLASTRewritePlaceholders` | **3,675 ns/op** | 18 allocs / 1,192 B |
| `BenchmarkKeysetCursorSignVerify` | **12,498 ns/op** | 37 allocs / 2,655 B |
| `BenchmarkApplyFieldGuardrails50Rows` | **46,213 ns/op** | 203 allocs / 19,335 B |

- **Distroless 容器镜像**：[deploy/Dockerfile](./deploy/Dockerfile)（基于 `gcr.io/distroless/static-debian12:nonroot`，内置 `/bastionsql healthcheck`）
- **Docker Compose 编排**：[deploy/docker-compose.demo.yml](./deploy/docker-compose.demo.yml)、[deploy/docker-compose.yml](./deploy/docker-compose.yml)、[deploy/docker-compose.split.yml](./deploy/docker-compose.split.yml)
- **Helm Chart**：[deploy/helm/bastionsql/](./deploy/helm/bastionsql/Chart.yaml)
- **MCP 与 OBO 集成指南**：[docs/guides/mcp-and-obo-integration.md](./docs/guides/mcp-and-obo-integration.md)
