---
template: sheet
theme: blueprint
title: BastionSQL 修复建议
subtitle: 按风险分级 · 文件级改动 · 验收标准
cols: 3
lang: zh
source: 2026-12-08 · main @ 9e6e70b
---

Lead: 结论先行——先修 5 个 P0，再谈功能。票据一致性、入站 TLS、读权限、写结果判定、CI 门禁决定这套系统能否交付。其余问题可以排期，不要继续堆新执行器。

## 实施状态（2026-12-08）

五个 P0 已全部落地，单测与 `go vet` 通过：

- P0-1 票据：接口签发 `bsql_wtk_`，默认校验器校验审批人/消费状态并原子消费，补未审批拒票与重放用例。
- P0-2 TLS：`--tls-cert/--tls-key` 启用 `ServeTLS`（最低 TLS 1.2），Compose 强制显式口令、参数哈希键，端口仅绑定本机。
- P0-3 读鉴权：`/system/info`、`/datasources`、`/apis`、`/candidates`、`/policy` 等按权限收紧；缺少定义查看权限时脱敏 SQL 与契约。
- P0-4 写结果：`isUncertainWriteError` 改为按 `pgconn`/`mysql`/网络/超时分类，只有连接中断与未知执行失败记 `UNCERTAIN`。
- P0-5 CI：`test-race` 挂载 PG 16 与 MySQL 8.4 并注入连接串，新增 60% `internal/` 覆盖率门槛、Playwright E2E job、非阻塞漏洞与 SBOM 扫描。

P1 已完成：风险原因码改为 `{code, params, text}` 并由前端 i18n 渲染；调用记录保留期可配置（默认 90 天）并每日分批清理；设备码迁入元数据表，带过期、单次消费与令牌加密存储。

仓库治理已完成：Node 原型（`src/`、`tests/`、`scripts/`、`tools/`、根 `package.json`/`app.js` 与过程文档）整体删除，未保留 `legacy/` 目录；根入口收敛为 Go 项目，`CHANGELOG.md`、两个 README、`CONTRIBUTING.md`、`SECURITY.md`、Helm 文档与 ADR 索引统一到 Go 1.27 基线，并强制 Go/Markdown/部署清单使用 LF。

P1 剩余项与 P2 也已落地：`StudioView` 拆成 17 个文件（最大 288 行）并加入 Vitest/Testing Library（9 个用例覆盖权限渲染、草稿保存、调试运行、错误提示与命令面板焦点陷阱）；Webhook 投递增加稳定 `event_id` 与跨副本租约表 `webhook_deliveries`；快照导出使用域分离 HMAC 签名，导入验签并统计 `skippedReleases`；新增 `audit checkpoint` 与 `audit verify --checkpoint` 外部锚点校验（服务端每日写本地文件，并可 POST 到 `BASTION_AUDIT_CHECKPOINT_URL` 外部接收端）；新增 Redis 限流后端（`BASTION_REDIS_URL`）；新增 `python-transform` 沙箱执行器（独立进程、超时强杀、输出上限、Unix rlimit）；新增 k6 `/svc/*` 与 `/mcp` 压测/soak 脚本。各项均已在本机安装真实依赖后实测，结果见 [验证记录](bastionsql-verification.md)。

## A 优先级总表 {span=2}

| 级别 | 问题 | 位置 | 工作量 | 验收 |
|---|---|---|---|---|
| P0 | 票据 ID 前缀与默认校验不一致 | `routes.go` · `sql_write.go` | 0.5 天 | 默认校验器拒绝未审批票据，且只消费一次 |
| P0 | 无入站 TLS，Compose 默认口令 | `server.go` · `docker-compose.yml` | 1 天 | HTTPS 可启动；缺少口令时拒绝启动 |
| P0 | 控制面读接口只认证不鉴权 | `httpcontrol/routes.go` | 1 天 | viewer 读不到 SQL 与数据源元数据 |
| P0 | 不确定写靠 `"commit"` 子串 | `sql_write.go` | 1 天 | 网络中断、超时、约束错误各有确定结果 |
| P0 | CI 不跑 PG、MySQL、浏览器 E2E | `.github/workflows/ci.yml` | 2 天 | 三类测试进流水线并变绿 |
| P1 | 后端英文文案直出 | `governance/service.go` · `web/src` | 3 天 | 中文界面不出现英文句子 |
| P1 | StudioView 1464 行、22 个 state | `web/src/views/StudioView.tsx` | 5 天 | 拆分后单文件小于 300 行 |
| P1 | 调用记录只增不删 | `store` · 迁移 | 2 天 | 保留期可配置，过期数据分批清理 |
| P1 | 设备码与 SSE 只在单进程 | `httpcontrol` · `mcpconsumer` | 3 天 | 两个副本可完成设备授权与事件推送 |
| P2 | Redis 限流、审计锚点、快照签名、压测 | 多处 | 1 季度 | 多副本与合规交付 |

## B P0-1 票据签发的一致性

`app.go` 的自定义校验器已经检查审批人与消费状态，但导出的 `DefaultStoreTicketVerifier` 没有。它还要求 `bsql_wtk_` 前缀，新接口签发的是 `wtk_`。当前主路径不受影响，库调用会拒票。

- 统一前缀：`routes.go` 的票据 ID 改为 `bsql_wtk_`。
- 默认校验器补审批与消费检查，避免未来调用方拿到不安全的默认值。
- 增加两个测试：未审批拒票、票据只能用一次。

```go
// internal/surface/httpcontrol/routes.go
rec := store.WriteTicketRecord{
    ID: "bsql_wtk_" + httpx.RandomHex(12),
    APIID: apiID, Environment: env,
    MaxEstimatedRows: req.MaxEstimatedRows,
    RequestedBy: actor.ID, Reason: reason, ExpiresAt: &expiresAt,
}
```

```go
// internal/engine/executor/sql_write.go
if t == nil || t.ApprovedBy == "" || t.ConsumedAt != nil {
    return berr.New(berr.CodeWriteApprovalRequired, "Write ticket is missing, unapproved, or consumed")
}
return st.ConsumeWriteTicket(ctx, ticketID)
```

## C P0-2 入站 TLS 与部署默认值

`server.go` 只调用 `srv.Serve(ln)`，没有 TLS 入口。`docker-compose.yml` 给 PG 口令和参数哈希键留了 `change_me` 默认值，连接串是 `sslmode=disable`，端口映射到宿主机所有网卡。

- 增加 `--tls-cert`、`--tls-key`，两者同时存在时调用 `ServeTLS`，最低 TLS 1.2。
- 允许反向代理终止 TLS，但要在文档写清 `--trust-proxy` 的信任边界。

```go
// internal/cli/server.go
srv := &http.Server{
    Handler: handler, ReadHeaderTimeout: 10 * time.Second,
    IdleTimeout: 90 * time.Second, MaxHeaderBytes: 1 << 20,
    TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12},
}
if cfg.TLSCertFile != "" && cfg.TLSKeyFile != "" {
    return srv.ServeTLS(ln, cfg.TLSCertFile, cfg.TLSKeyFile)
}
return srv.Serve(ln)
```

Compose 改动清单：

- `POSTGRES_PASSWORD` 改为必填，去掉 `change_me` 默认值。
- `BASTION_PARAM_HASH_KEY` 改为必填，生产环境不再使用 demo 值。
- 连接串 `sslmode` 从 `disable` 改为 `require`，有证书时用 `verify-full`。
- 端口映射改为 `127.0.0.1:4174:4174`，只监听本机。
- 容器加 `read_only`、`cap_drop: ["ALL"]`、`no-new-privileges`。

## D P0-3 控制面读权限

`/api/v1/apis`、`/apis/{id}`、`/datasources`、`/roles`、`/policy`、`/components` 直接挂 handler。任何登录账号都能读发布定义，发布记录里含完整 SQL。建议按最小权限收紧，并对定义做按角色的裁剪。

| 路由 | 建议权限 | 说明 |
|---|---|---|
| `/apis`、`/catalog/openapi` | `api:read` | 目录可以全员可见 |
| `/apis/{id}`、`/releases`、`/candidates` | `api:read` + 定义裁剪 | 无编辑或审批权限时置空 `definition` |
| `/datasources` | `datasource:manage`、`api:edit`、`api:approve` | viewer 不需要看到连接元数据 |
| `/roles`、`/policy` | `iam:manage`、`api:approve` | 角色与策略属于治理配置 |
| `/components` | `api:read` | 组件不含密钥，可保留只读 |

```go
// internal/surface/httpcontrol/routes.go
func (h *Handler) redactDefinitions(ctx context.Context, actor *store.AccountRecord, rels []store.ReleaseRecord) []store.ReleaseRecord {
    if h.hasAnyPerm(ctx, actor, "api:edit", "api:approve", "api:activate") {
        return rels
    }
    for i := range rels {
        rels[i].DefinitionJSON = nil
    }
    return rels
}
```

候选记录同样处理。前端在编辑页请求定义时，用 `api:edit` 权限判断是否展示 SQL 面板。

## E P0-4 写结果判定

`isUncertainWriteError` 的兜底是 `strings.Contains(err, "commit")`。驱动改文案，确定失败会被记成 `UNCERTAIN`；提交超时又可能被当成普通失败。三态账本的价值取决于这个判定。

- 只在明确的“结果未知”场景标记 `UNCERTAIN`：超时、连接重置、EOF、SQLSTATE 08 类、MySQL 2006/2013/1053。
- 约束冲突、唯一键冲突、语法错误属于确定失败，标记 `ABORTED`。
- 其余未知错误按 fail-closed 记 `UNCERTAIN`，并写审计事件，等待人工核对。

```go
func isUncertainWriteError(err error) bool {
    if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) || errors.Is(err, driver.ErrBadConn) {
        return true
    }
    var netErr net.Error
    if errors.As(err, &netErr) && netErr.Timeout() {
        return true
    }
    if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
        return true
    }
    var pgErr *pgconn.PgError
    if errors.As(err, &pgErr) {
        return strings.HasPrefix(pgErr.Code, "08") || strings.HasPrefix(pgErr.Code, "57P0")
    }
    var myErr *mysql.MySQLError
    if errors.As(err, &myErr) {
        switch myErr.Number {
        case 1053, 2006, 2013:
            return true
        }
    }
    var bastionErr *berr.BastionError
    if errors.As(err, &bastionErr) {
        return false
    }
    return true
}
```

补充 chaos 测试：提交前断网、提交后断网、锁等待超时、唯一键冲突。

## F P0-5 CI 门禁

现有 CI 跑 Go 单测、race、React 构建和空目录冒烟，但不跑 PG、MySQL 和浏览器 E2E。三个测试都已有跳过开关，接线即可。

- `test-race` 增加 PostgreSQL 16 与 MySQL 8 服务，设置 `BASTION_TEST_PG_URL`、`BASTION_TEST_MYSQL_URL`。
- 新增 E2E job：构建二进制、启动 demo、安装 Chromium、跑 `tests/e2e-go/workbench.spec.mjs`。
- 覆盖率门槛先设 60%，只统计 `internal/`。
- 增加 `govulncheck`、Syft SBOM、Cosign 签名，失败不阻塞合并但必须可见。

CI 接线清单：

- 在 `test-race` job 增加 `services.postgres`（`postgres:16-alpine`）和 `services.mysql`（`mysql:8.0`），配置健康检查与端口映射。
- 用 job 级 `env` 注入 `BASTION_TEST_PG_URL` 和 `BASTION_TEST_MYSQL_URL`，指向本地服务。
- 现有测试从环境变量读取连接串，未设置时自动跳过；设置后即会执行真实集成用例。
- MySQL 测试使用 `BASTION_TEST_MYSQL_URL`，PG 测试使用 `BASTION_TEST_PG_URL`。

E2E 跑法：

```bash
go build -o bastionsql ./cmd/bastionsql
./bastionsql demo --host 127.0.0.1 --port 4188 &
npm ci
npx playwright install --with-deps chromium
BASTION_BASE_URL=http://127.0.0.1:4188 npx playwright test
```

## G P1 可维护性

> 状态（2026-12-08）：本组全部完成。`web/src/views/StudioView.tsx` 由 1464 行降到
> 288 行，hooks 与面板均小于 300 行；`npm --prefix web test` 已接入 CI。

- **风险原因码**：`CandidateRiskBundle.Reasons` 改成 `{code, params}` 结构，保留英文文本给 CLI。前端用 i18next 映射 `RISK_SQL_TEMPLATE_MODIFIED`、`RISK_FIELD_REMOVED` 等。这样中文界面不再混出英文句子。
- **拆分 StudioView**：抽出 `useDraftEditor`、`useDebugRun`、`FieldsPanel`、`ParamsPanel`、`OrchestrationPanel`。目标单文件小于 300 行，状态按领域分组。
- **前端测试**：引入 Vitest 与 Testing Library。先覆盖权限渲染、草稿保存、调试运行、错误提示四类。命令面板补焦点陷阱与 Esc 关闭。
- **调用记录保留**：新增迁移 `0008_invocation_retention`，加 `created_at` 索引与 `PurgeInvocations(before, batch)`。配置 `BASTION_INVOCATION_RETENTION_DAYS`，默认 90 天，每日分批删除。审计链单独保留。
- **多副本语义**：设备码从进程内 map 移到元数据表，带过期时间；SSE 事件走 PG `LISTEN/NOTIFY`；Webhook 投递加 `event_id` 去重与租约。

## H P2 规模化

> 状态（2026-12-08）：以下五项均已实现，见 CHANGELOG `Unreleased` 与
> `docs/ops/deployment.md`。Redis 与 Python 沙箱均为可选后端，默认关闭。

- **Redis 限流**：保留现有 PG 共享计数，新增 Redis 适配器，按部署选择。
- **审计外部锚点**：每日把链头哈希写入对象存储或时间戳服务，提供 `audit verify --checkpoint`。
- **快照签名**：导出时用 KeyRing 签名，导入时验签；报告跳过数量，不只是成功数量。
- **压测与 soak**：用 k6 覆盖 `/svc/*` 与 `/mcp`，记录 P95、错误率、连接池等待；跑 2 小时 soak。
- **python-transform 沙箱**：独立进程、只读输入、CPU 与内存上限、超时强杀。

## I 仓库治理

| 项 | 动作 |
|---|---|
| 双实现 | ✅ Node 原型整体删除（仓库外归档），不保留 `legacy/` 目录 |
| 根入口 | ✅ 根目录不再有 `package.json`/`app.js`；Go 构建与 `web/`、`tests/e2e-go/` 各自独立 |
| 许可 | ✅ 统一为 ISC，两个 README 均写明许可段 |
| 文档 | ✅ 已按 Go 重写架构文档、`SECURITY.md` 与 ADR 索引 |
| 旧 UI | ✅ 旧 UI 随 Node 原型删除，工作台只保留 `web/` |

## J 修复顺序

| 时间 | 动作 | 门 |
|---|---|---|
| 第 1 周 | B、C、D、E 与对应测试 | viewer 读不到 SQL；HTTPS 可启动；写判定有 chaos 测试 |
| 第 2 周 | F 接入 PG、MySQL、E2E | 三类测试在 CI 变绿 |
| 第 3–4 周 | G 的原因码、StudioView、前端测试、保留策略 | 中文界面无英文；单文件小于 300 行 |
| 1 季度 | H 的 Redis、审计锚点、签名、压测 | 多副本与合规交付有证据 |

每步合并前跑：

```bash
go vet ./...
go test ./...
go test -race ./...
npm --prefix web run typecheck
```

## K 不建议现在做

- 不要继续加新执行器。先把写路径判定和审批票据做对。
- 不要扩大自研密码学。审计链缺外部锚点，继续加算法收益很低。
- 不要用微基准做容量承诺。先有端到端压测数据。
- 不要先做 python-transform。企业身份与交付门禁的优先级更高。
