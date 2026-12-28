# BastionSQL

[![CI](https://github.com/andylaijianbo/bastionsql/actions/workflows/ci.yml/badge.svg)](https://github.com/andylaijianbo/bastionsql/actions/workflows/ci.yml)
[![Release](https://github.com/andylaijianbo/bastionsql/actions/workflows/release.yml/badge.svg)](https://github.com/andylaijianbo/bastionsql/actions/workflows/release.yml)
[![Go Report Card](https://goreportcard.com/badge/github.com/andylaijianbo/bastionsql)](https://goreportcard.com/report/github.com/andylaijianbo/bastionsql)
[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](./LICENSE)

[English](./README.md) | **简体中文**

**面向 AI Agent 的受控 SQL-to-API 与双面 MCP 网关** —— 采用零 CGO 的 Go 1.27 单一静态二进制构建，内嵌 React 19 Workbench 工作台、WASM PostgreSQL + TiDB MySQL 语法树防火墙、跨实例 3 态幂等写锁与防篡改 HMAC 审计链。

---

## 用 CLI 发布并调用第一个 API

选择与系统（`windows`、`linux`、`darwin`）和处理器（`amd64`、`arm64`）匹配的发行包。用 PowerShell 的 `Get-FileHash -Algorithm SHA256`、Linux 的 `sha256sum` 或 macOS 的 `shasum -a 256` 计算压缩包摘要，与同版 `checksums.txt` 中对应文件的值核对。解压后把可执行文件放进 PATH，运行 `bastionsql version` 即可确认安装。[发行下载页](https://github.com/andylaijianbo/bastionsql/releases)

在第一个终端启动内置演示服务，保持运行。

```sh
bastionsql demo --host 127.0.0.1 --port 4174
```

在第二个 PowerShell 终端执行下面的命令。作者提交新建的订单 API 并运行验收，审核人批准发布，管理员为消费者授权。

```powershell
$env:BASTION_SERVER = 'http://127.0.0.1:4174'
$env:BASTION_DATA_SERVER = $env:BASTION_SERVER
bastionsql init orders-project
Set-Location orders-project
bastionsql project lint
$env:BASTION_TOKEN = 'bsql_a_demo_author_01'
bastionsql api apply -f apis/orders.yaml
bastionsql api debug starter-orders --env prod
$candidate = (bastionsql api propose starter-orders --env prod -o json | ConvertFrom-Json).candidate.id
bastionsql review acceptance $candidate
$env:BASTION_TOKEN = 'bsql_a_demo_reviewer_01'
bastionsql review impact $candidate
bastionsql review approve $candidate
bastionsql review activate $candidate
$env:BASTION_TOKEN = 'bsql_a_demo_admin_01'
bastionsql consumer binding create --consumer demo-orders-reader --api starter-orders --env prod --fields id,status
$env:BASTION_CONSUMER_TOKEN = 'bsql_c_demo_orders_reader_01'
bastionsql discover --env prod
bastionsql describe starter-orders --env prod
$result = bastionsql call starter-orders --env prod -o json | ConvertFrom-Json
$result.data
bastionsql trace get $result.meta.traceId
```

消费者看到的每行只有 `id`、`status` 两个获准字段。最后一条命令会查出这次调用的消费者、环境和发布版本。项目包含多个 API 和组件时，可以在清单目录运行 `project plan` 预览变更，再用 `project apply` 保存草稿。[GitOps 项目示例](./examples/gitops-starter/README.md)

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
    AST["SQL AST 防火墙 (go-pgquery WASM + TiDB + ClickHouse 解析器)"]
    GRD["运行护栏 (脱敏/拒显、游标签名、OBO 行级隔离、3 态写幂等)"]
  end

  STORE[("元数据存储: SQLite / PostgreSQL 16\n(AES-256-GCM 密钥环 + HMAC 审计链)")]
  DB[("业务数据源: PG / MySQL / StarRocks / Doris / ClickHouse / Trino / SQLite / HTTP\n(NetGuard IP 钉扎 + TLS/mTLS)")]

  UI --> CTRL --> GOV --> STORE
  MCPA --> GOV
  HTTP --> AST --> GRD --> DB
  MCPC --> AST
  STORE -. "PG LISTEN/NOTIFY O(1) 路由失效通知" .-> Data
```

---

## 从源码构建并打开工作台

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

- **真单静态二进制**：零 CGO（精简构建的 linux/amd64 产物约 `67 MiB`，CI 上限 72 MiB），通过 `//go:embed` 编译打包 React 19 UI（零 sourcemap）、数据库迁移 SQL、`approval-policy.yaml` 与 ADR-0031。
- **SQL AST 安全防火墙**：`:param` 词法扫描 + 有界 `wasilibs/go-pgquery` WASM 解析池 + `tidb/pkg/parser` + ClickHouse 语法解析器 + 1024 LRU 缓存；严格拦截多语句、`FOR UPDATE` 锁表、`SELECT ... INTO`、写 CTE 与副作用函数（`pg_sleep`、`LOAD_FILE`）。ClickHouse 消费端 SQL 另拒绝 `system` 库、表函数（仅允许有界 `numbers`/`zeros`/`ones`）、`SETTINGS` 与 `FORMAT`；Trino 拒绝 `system.*` 表。写入支持 PostgreSQL、MySQL/MariaDB/TiDB 与 SQLite；StarRocks、Doris、ClickHouse、Trino 当前只读。
- **控制面与数据面严格隔离**：
  - 控制面（`/api/v1/*`、`/mcp-author`）仅接受人类登录 Cookie+CSRF 或 `bsql_a_*` 令牌，拒绝 `bsql_c_*`。
  - 数据面（`/svc/*`、`/mcp`）仅接受 `bsql_c_*` 消费凭据，拒绝 `bsql_a_*`。
- **AI 编排禁越权（`/mcp-author`）**：仅暴露 6 个安全编排与试跑/提议工具，拒绝 `approve`/`activate`/`rollback` 并返回 `BASTION_FORBIDDEN`。
- **企业级数据安全、标准网关响应头与可观测性**：字段脱敏与禁止读取拒止（`BASTION_FIELD_DENIED`）、OBO 行级租户过滤、HMAC 签名键集游标分页、跨实例 3 态写幂等锁、NetGuard 防 SSRF、可配置 CORS（`--cors-origins`）与安全响应头、标准 `X-RateLimit-*` 与 `X-Bastion-Trace-Id` 响应头、AES-256-GCM 密钥轮换、无损便携快照导入导出（含组件库与自定义角色）、Prometheus `/metrics` 耗时直方图与分面指标及防篡改审计链。
- **企业接入与生态集成**：OIDC 授权码 + PKCE 浏览器登录与 IdP 组→角色映射；MCP OAuth 2.1（RFC 9728 资源元数据、授权服务器元数据、动态客户端注册、授权码 + PKCE、`client_credentials`）与基于绑定的 scope；契约级声明式过滤/排序白名单（`eq/ne/gt/gte/lt/lte/in/between/like/isnull/notnull`，支持 `?amount_gte=100&sort=-created`）。
- **治理运营能力**：分钟/日/月多窗口请求配额、单次行数上限与日/月行数/字节预算；按消费方用量账本（7/30 天错误率、P95、行数、字节、拒绝原因）与 CSV 导出、异常规则告警；飞书/Slack/Teams/企业微信原生 Webhook 卡片与 SMTP 邮件兜底；到期前 30/7/1 天提醒；Vault Transit / AWS KMS 外部密钥。
- **客户端 SDK 与导出**：零依赖 TypeScript / Python SDK（鉴权、`BASTION_*` 错误、`Retry-After` 重试、keyset 分页迭代）；目录内可运行的 cURL/TypeScript/Python/MCP 代码片段；一键导出预配置 Bearer 鉴权的 Postman v2.1 / Bruno 集合。
- **原生 GitOps 与开发者 CLI**：本地 `~/.bastionsql/config.json` 登录凭证（支持 Device Flow 与 `--token`）、离线 `api lint` 静态契约校验、`api diff --exit-code` 漂移检测、`bastionsql init` 脚手架及完整 IAM/组件/审批 CLI。

---

## 与主流开源 API 平台对比及核心取舍

| 能力维度 | BastionSQL | 传统 API 网关 (Kong / APISIX) | 自动 CRUD 引擎 (PostgREST / Hasura) | 通用 DB MCP Server |
|---|---|---|---|---|
| **SQL-to-API + MCP 双面同源** | 单一 `CapabilityIR` 同时编译 HTTP + OpenAPI 3.1 + MCP | 仅 HTTP 代理与路由 | 仅 REST / GraphQL | 仅裸 SQL 工具调用 |
| **SQL AST 防火墙（零 CGO）** | 内置 PG WASM + MySQL 解析器（缓存命中 `~235 ns`） | 无 | 仅表结构反射 | 多数允许 LLM 自由拼接 SQL |
| **职责分离与风控审批流** | 原生 ADR-0031 风险策略 + 互斥编辑锁 + 接入审批队列 | 依赖外部 CI/CD 插件 | 无 | 无 |
| **交付与运维形态** | 单一静态二进制（`~67 MiB`），内嵌零配置 SQLite | Nginx/LuaJIT + etcd/PG + 复杂插件生态 | 需外部 PG 配合 | 需 Node/Python 运行时 |

**明确取舍（刻意不做的功能，以保持轻量化与安全边界）：**
- **不做通用 L4/L7 流量代理与通用 WAF 插件市场**：聚焦受控数据库能力、受控 HTTP 上游与 AI Agent MCP 工具；如需边缘 WAF 或复杂流量染色，可在前置接入 Envoy/Nginx。
- **不向消费端 Agent 开放任意自由 SQL 执行**：消费端永远只能调用经过参数化、AST 校验与字段脱敏编译的契约端点。
- **不引入内嵌多节点 Raft 或外部 Redis 强依赖**：多实例水平扩展通过无状态 `--role=data` 节点共用 PostgreSQL 16（`LISTEN/NOTIFY`、共享限流窗口与写幂等租约）实现。

---

## CLI 全量命令参考

```bash
# 初始化与 GitOps 流水线
bastionsql version [--output json]
bastionsql init my-api-repo
bastionsql context set|use|ls
bastionsql project lint|plan|apply
bastionsql api lint my-api-repo/apis/orders.yaml --dialect sqlite
bastionsql api diff -f my-api-repo/apis --env prod --exit-code

# 开发者与管理员日常操作 CLI
bastionsql doctor
bastionsql login [--token bsql_a_...]
bastionsql whoami
bastionsql datasource ls|create|test|schema
bastionsql api ls|get|apply|debug|propose|rollback|cache purge
bastionsql catalog ls|openapi|request-access
bastionsql component ls|apply|delete
bastionsql review ls|acceptance|impact|approve|reject|activate|approve-access|reject-access
bastionsql discover [--env prod]
bastionsql describe <api-id>
bastionsql call <api-id>
bastionsql mcp-stdio [--env prod] [--author]
bastionsql trace get <trace-id>
bastionsql user ls|create|enable|disable
bastionsql user token ls|issue|revoke
bastionsql role ls|create|delete
bastionsql consumer ls|create|enable|disable
bastionsql consumer key issue|revoke
bastionsql consumer binding ls|create|revoke
bastionsql snapshot export|import

# 服务端与运维灾备
bastionsql demo [--host 127.0.0.1 --port 4174]
bastionsql server [--role all|control|data --listen 0.0.0.0:4174 --cors-origins https://app.example.com]
bastionsql healthcheck --url http://127.0.0.1:4174/readyz
bastionsql sync export --out bundle.json
bastionsql sync import --file bundle.json
bastionsql key rotate --new-key-id k2 --new-secret <secret>
bastionsql store migrate|backup|restore
bastionsql audit verify
```

完整 GitOps 上手示例请参阅 [examples/gitops-starter](./examples/gitops-starter/README.md)。

---

### 如何解读运行结果

- 当近 30 天的调用记录存在已知缺口时，`bastionsql review impact <candidate-id>` 会提示记录不完整。此时 `incomplete` 为真，名单可能遗漏调用方。
- 调用 `GET /api/v1/audit?full=true` 后，即使 HTTP 返回 200，也应分别检查链校验结果 `verified` 和缺失记录列表 `missingGovernanceAudit`。
- Webhook 尽力投递。可按实例监控 `bastionsql_webhook_events_dropped_total`。队列满时丢弃的事件不会进入该实例的重试流程。

## 基准性能与容器部署

在 Windows/amd64（`Intel Core i5-6300HQ` 4 核，`CGO_ENABLED=0 go test -run '^$' -bench=. -benchmem -benchtime=500ms`）实测结果：

| 基准项 | 单次耗时 | 内存分配 / 说明 |
|---|---|---|
| `BenchmarkCircuitBreakerAndRateLimiterContention` | **105.5 ns/op** | 0 allocs / 0 B |
| `BenchmarkSQLASTAnalyzeCacheHitMySQL` | **244.2 ns/op** | 0 allocs / 0 B |
| `BenchmarkSQLASTAnalyzeCacheHitPG` | **286.1 ns/op** | 0 allocs / 0 B |
| `BenchmarkSQLASTRewritePlaceholders` | **1,355 ns/op** | 3 allocs / 320 B |
| `BenchmarkKeysetCursorSignVerify` | **12,730 ns/op** | 32 allocs / 2,534 B |
| `BenchmarkDataPlaneHTTPInvokeParallel/CacheHit` | **80.3 µs/op** | 4 核并行缓存命中 |
| `BenchmarkMCPConsumerDirectModeParallel` | **76.8 µs/op** | 4 核并行直接 MCP 调用 |

- **完整性能评测报告**：[docs/benchmarks.md](./docs/benchmarks.md)
- **Makefile 自动化构建**：`make web`、`make build`、`make test`、`make bench`、`make demo`、`make docker`、`make acceptance`（干净构建 → 空库启动 → 管理员登录）
- **Distroless 容器镜像**：[deploy/Dockerfile](./deploy/Dockerfile)（基于 `gcr.io/distroless/static-debian12:nonroot`，内置 `/bastionsql healthcheck`）
- **Docker Compose 编排**：[deploy/docker-compose.demo.yml](./deploy/docker-compose.demo.yml)、[deploy/docker-compose.yml](./deploy/docker-compose.yml)、[deploy/docker-compose.split.yml](./deploy/docker-compose.split.yml)
- **Helm Chart**：[deploy/helm/bastionsql/](./deploy/helm/bastionsql/Chart.yaml)
- **MCP 与 OBO 集成指南**：[docs/guides/mcp-and-obo-integration.md](./docs/guides/mcp-and-obo-integration.md)
- **错误码参考（RFC 9457）**：[docs/errors.md](./docs/errors.md)
- **Agent 索引**：[llms.txt](./llms.txt)；运行中的实例也会在 `/llms.txt` 列出自身的入口
- **治理、版本策略与路线图**：[GOVERNANCE.md](./GOVERNANCE.md)、[MAINTAINERS.md](./MAINTAINERS.md)、[ROADMAP.md](./ROADMAP.md)
- **企业集成指南**：[docs/guides/enterprise-integration.md](./docs/guides/enterprise-integration.md)（OIDC、MCP OAuth 2.1、查询过滤、通知、Vault/KMS、配额、用量、SDK）
- **消费方 SDK**：[sdk/README.md](./sdk/README.md)

---

## 参与贡献

欢迎提交 Issue 与 Pull Request。架构边界、验证命令与 PR 清单见
[CONTRIBUTING.md](./CONTRIBUTING.md)；安全问题请按 [SECURITY.md](./SECURITY.md)
私下报告。

Node.js 22 仅用于构建 `web/` 下的 React 工作台和运行 `tests/e2e-go/` 的
Playwright 浏览器 E2E。服务端、CLI 与全部 Go 测试只需要 Go 工具链。

## 许可证

BastionSQL 使用 [ISC License](./LICENSE) 发布。
