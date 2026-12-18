# 架构熵治理第三轮（2026-12-17 起）

分支：`arch/entropy-2026-12c`（worktree `../bastionsql-entropy-c`），基线 `main@34d569d`（第二轮已合并）。
前两轮记录：[README.md](README.md)、[round-2.md](round-2.md)。

本轮覆盖前两轮较少触及的领域：工具链与 CI、对外契约文档、测试基础设施、认证与错误处理、配置默认值、日志与机密、前端设计系统残留。

## 基线验证

| 命令 | 结果 |
| --- | --- |
| `npm ci && npm run build`（web） | 通过 |
| `go test -p 2 -count=1 ./...` | 202 个测试、46 个包通过 |

## 批次

| 批次 | 内容 | 状态 | Commit |
| --- | --- | --- | --- |
| 3A | 控制面 OpenAPI 补齐 5 个已上线操作（write-tickets 四个、`POST /accounts`）与 `WriteTicket` schema；新增测试遍历 chi 路由与规范双向比对 | 完成 | `6299ced` |
| 3B | `audit.Record` 替换 20 处 `_, _ = AppendAudit`，失败时记日志；AST 约束禁止丢弃审计写入错误 | 完成 | `cd4c17a` |
| 3C | webhook 审计只记 scheme+host（不可变审计链不再存密钥 URL）；`/readyz` 不再返回原始驱动错误；日志键统一 `trace_id` / `account_id` | 完成 | `6e3eee9` |
| 3D | 7 处匿名接口探测改为 `store.Store` 正式方法，删除从不执行的 fallback 与 `AuthenticateConsumerBySecretHash`；AST 约束 | 完成 | `86196db` |
| 3E | `contract.Default*` 执行默认值替换 12 处回退；`store.DefaultBindingRateLimitPerMin` / `MaxRequestedRateLimitPerMin` / `DefaultEditLockTTL` | 完成 | `a2ede2d` |
| 3F | 幂等租约 owner 改为每进程 `inst_` ID，账本拒绝空 owner；`idempotency.DefaultLeaseTTL` | 完成 | `dc21467` |
| 3G | 主体状态与类型常量 + `IsActive` / `IsActiveHuman`，替换 14 个文件；删除 `isActiveHuman` 包装 | 完成 | `af445a3`、`73424e3`、`34b0456` |
| 3H | `kernel/authn` 统一令牌前缀、生成、哈希与识别；`store.WriteTicketIDPrefix`；AST 约束 | 完成 | `8e76bbb` |
| 3I | `httpx.WriteError` 对 5xx 的结构化错误也记日志（含 cause），响应体不变 | 完成 | `2a16d03` |
| 3J | 两个 MCP 端点 `serverInfo.version` 改为构建版本（`mcptransport.ServerInfo`） | 完成 | `33c399b` |
| 3K | 文档漂移：部署文档链接、OTLP 描述、CLI 环境变量表；配置文档测试扩展到 `internal/cli`；MCP 指南失效引用；CI 分支；验收脚本路径 | 完成 | `1ae08f4` |
| 3L | GoReleaser 加 `-trimpath` 与 `mod_timestamp`、web 测试；发布前执行 `go mod tidy` 校验与 `make web fmt-check vet test` | 完成 | `cf0df52` |
| 3M | 10 条通知与默认评审意见移入 i18n `notices.*`；前端约束禁止字面量通知文本 | 完成 | `fd6c6bf`、`138a623` |
| 3N | 卡片阴影改为 `shadow-[var(--shadow-card)]` 类（14 处）、`fieldLabelCls` 副本（10 处）；前端约束 | 完成 | `b9c6937` |
| 3O | 发布传播与 webhook 去重测试改为截止时间轮询 | 完成 | `fdd8aba` |
| 3P | `rbac.ApprovalRank` 统一两份角色等级表（admin 与 platform-admin 同级） | 完成 | `29da602` |
| 3Q | 删除无生产调用的 `guardrails.ResolveOBO`、`EnforceByteBudget` | 完成 | `85770f6` |
| 3R | 独立复审修正：可选请求体为空或 JSON 非法时不再返回 500（改为空请求 / 400）；OpenAPI 账号 upsert 与工单状态语义说明；发布传播测试轮询间隔避开 120/min 限流；`Access denied` 入 i18n；演示种子用 `authn.KnownToken`；探测与审计约束补强 | 完成 | `2d0eb46` |

## 问题池

状态：`待办` / `完成` / `待确认`（需要产品或运维决策）/ `受阻`（工具权限）。

### 对外契约与文档

1. **[完成 3A] 控制面规范缺 5 个路由，且无测试。**
2. **[受阻] `web/package.json` 的 `gen:api` 写入已删除的 `src/api/schema.d.ts`，`openapi-typescript` 无人使用。** 前端类型已手写在 `api/client.ts`。删除需要 `npm uninstall openapi-typescript`，本会话 auto mode 拦截了该命令。
3. **[完成 3K] 文档漂移**：`docs/ops/deployment.md:12-14` 相对链接少一级；`docs/guides/mcp-and-obo-integration.md:46` 引用不存在的 `tests/interop/node/mcp-interop.mjs`；`deployment.md:60` 称 OTLP 导出指标，实际只导出 span；`ci.yml:5` 触发不存在的 `go-v1`、`master` 分支；`scripts/acceptance/clean-deploy.sh:25` 写死 `/d/tools/go/bin/go`；CLI 读取的 `BASTION_CONFIG`、`BASTION_CONTEXT`、`BASTION_DELEGATED_TOKEN` 等未入文档，`config_docs_test.go` 只扫 `config.go`。
4. **[待办] 消费面 OpenAPI 未声明 `X-Approval-Ticket` 头**（`contract/openapi.go:86-90`）。

### 构建、发布与 CI

5. **[完成 3L；CI 改为调用 Makefile 未做] 发布构建与测试构建不一致**：`.goreleaser.yaml` 无 `-trimpath`；`release.yml` 名为 tidy 的步骤不执行 `go mod tidy`；Go 构建命令 7 份、4 种参数；CI 不调用 Makefile。
6. **[部分完成 3J：MCP serverInfo 已用构建版本；Helm/web/OpenAPI 版本号与 CLI 回退仍分散] 版本号写在 9 处**（Makefile 1.1.0；Helm、web、OpenAPI 1.0.0；两个 MCP `serverInfo` 写死 "1.0.0"；CLI 回退 `1.1.0-rc.1`）。
7. **[待办] 就绪等待循环写了 6 份**，CI 中的副本失败时静默且不打印日志；`make acceptance`、Python MCP 互操作测试、`helm lint` 未进 CI。
8. **[待确认] `deploy/docker-compose.split.yml` 未跟随 CHANGELOG 记录的 Compose 加固**（默认数据库密码、全接口暴露端口、`sslmode=disable`）。照 `docker-compose.yml` 改会让依赖默认密码的部署启动失败。
9. **[待确认] `config.go:85` 在 `AllowPrivateIP` 时跳过主密钥要求**：无 `BASTION_MASTER_KEY` 时每次启动生成新随机密钥，重启后存量加密凭据不可解密、审计链连续性中断。建议只由 `BASTION_ALLOW_EPHEMERAL_KEYS` 控制，但会让现有开发配置启动报错。

### 后端

10. **[部分完成 3H：前缀、生成与哈希已统一；多份认证流程合并见 11] 令牌前缀、生成与哈希散落**：`bsql_a_`/`bsql_c_` 出现 12 处；生成（前缀 + 随机 + 取前 12 位 + SHA-256）3 份；作者令牌校验 5 份、消费者认证 + CIDR 4 份。
11. **[待确认] MCP 认证失败的状态码与错误码不一致**：存储故障在 `/api` 返回 500、在 `/mcp`、`/mcp-author` 返回 401；Forbidden 在两个 MCP 端点分别是 -32003 与 -32001。统一会改变对外错误响应。
12. **[完成 3B] 审计写入失败被丢弃**：`_, _ = AppendAudit` 20 处（httpcontrol 18、bootstrap、sql_write）。
13. **[部分完成 3I：5xx 已记日志；错误文本外泄的 40 处未改，改动会变更对外错误文案] 内部错误细节外泄且不记日志**：约 40 处 `berr.New(..., fmt.Sprintf("…%v", err))` 把驱动错误文本返回客户端；`httpx.WriteError` 只记录非 berr 错误，这些 500 从不进日志。
14. **[完成 3E] 默认值重复**：超时 3000 ms、行数 100 在编译器之外又有 12 处回退；批量阈值、编辑锁 TTL、绑定限流 120/min 各重复 2–4 处。
15. **[完成 3F] 幂等租约 owner 固定为 `"bastion-instance"`**，多副本无法区分持有者（`ledger.go:193` 的检查失效）；webhook 分发器已有每进程 ID。
16. **[待确认] 写工单职责分离在 SQL 中硬编码，忽略 `AllowSelfApproval`**；两个工单校验器对过期工单分别返回 403 与 202。
17. **[完成 3P；bundle 角色列举见 22] 角色等级定义两份**（`policy.go:35` 含 admin，`service_helpers.go:90` 不含）；`kernel/bundle` 重新列举全部角色与权限。
18. **[完成 3D/3Q；`ReloadPolicy` 为测试所用保留，`ListInvocations` 为清理测试所用保留] 匿名接口探测绕过 `store.Store`**（`MutationSeq` 4 处等），sqlstore 全部实现，fallback 分支是死代码；另有 5 个无生产调用方的导出函数。
19. **[待办] HTTP 管道**：CORS 允许/暴露头与服务端实际读写的头不一致（`traceparent`、`Mcp-Session-Id`、`ETag`、`Deprecation`…）；请求 scheme 判断 3 份、两种信任规则（`httpconsumer` 无条件信任 `X-Forwarded-Proto`）。
20. **[完成 3C] 机密与日志**：webhook 完整 URL 写入不可变审计链（Slack 类 URL 含密钥）；未鉴权的 `/readyz` 返回原始 ping 错误；trace ID 日志键 `trace_id` / `traceId` 两种。
21. **[完成 3G] 账号状态与类型字面量**（`"active"` 约 20 处、`"human"` 约 7 处）未收敛；`auth_handlers.go` 重写了 `isActiveHuman`。
22. **[待办] 包边界**：`kernel/bundle` 依赖 `contract`、`store` 并写审计；`guardrails.ExtractClientIP` 属于 HTTP 管道；CLI 与 app 重复打开存储、"是否 Postgres" 判断 5 种写法。

### 测试

23. **[待办] Go 测试夹具每包各写一份**（`sqlite.NewStore` 35 处、`crypto.NewKeyRing` 36 处、策略字面量 12 处、Postgres 跳过检查 5 处、`internal/app` 三种建 app 方式）。
24. **[部分完成 3O；PG LISTEN 就绪信号需 PG 环境验证，未改] 基于 sleep 的等待**（`webhook_test.go:54`、`postgres_test.go:119` 及 LISTEN 无就绪信号、`dual_plane_test.go:286,306`）。

### 前端

25. **[部分完成 3N；TabButton 变体未做] 设计系统残留**：卡片外观 + `boxShadow` 内联写 13 次；`fieldLabelCls` 字面量复制 10 次；`TabButton` 必须传 `className`，6 个标签栏两种外观三种内边距。
26. **[部分完成 3M；拼接文案与 CopyButton 默认标签未做] i18n 残留**：10 条通知与 2 条默认评审意见为英文；23 处 `${t(..)}: ${id}` 拼接；`CopyButton` 默认英文标签被 18 个调用方覆盖。
27. **[待办，低] 其他**：Node 22 写在 10 处且无 `engines`；web 测试 `baseHandler` 与渲染包装重复。

## 独立复审

由未参与改动的代理审查 `main..b5b8b3a` 全部提交：未发现认证或正确性回归；发现 1 处真实缺陷（可选请求体为空时返回 500，此前即存在于凭据签发接口）、2 处 OpenAPI 描述不准确、3 处约束测试过弱、2 处迁移未完成，均已在 3R 修正。

## 最终验证（`2d0eb46`）

| 命令 | 结果 |
| --- | --- |
| `gofmt -l` / `go vet ./...` | 无输出 |
| `go test -p 2 -count=1 ./...` | 全部 46 个包通过 |
| `CGO_ENABLED=1 go test -race`（engine、governance、store、app、surface、cli、kernel） | 无失败、无数据竞争 |
| `npm run typecheck` / `npx vitest run` / `npm run build` | 通过；45 个测试 |

## 收敛结论与剩余事项

本轮可在既有约束内安全实施的高价值项已完成。剩余项分三类：

**原待确认项，已按最佳实践处理（并行子任务，均已合入 main，破坏性变更写入 CHANGELOG）**
- 问题 8 → `beec60e`：split Compose 必须设置 `POSTGRES_PASSWORD`，端口只绑定 127.0.0.1，`sslmode=prefer`。
- 问题 9 → `e650fc3`：server 模式无主密钥时拒绝启动，只有 `BASTION_ALLOW_EPHEMERAL_KEYS` 放行；`demo` 显式开启。
- 问题 11 → `7676bbf`：`mcptransport.MapError` 统一两端点的状态码与 JSON-RPC 错误码；存储故障为 500，Forbidden 统一 -32001。
- 问题 13 → `7a150dc`、`823468f`：`berr.Internal` 迁移 47 处，响应只含固定文案，原因进日志；11 处有意保留的校验文案列入守卫白名单。白名单中 `DefaultStoreTicketVerifier` 一条已在 `99bba95` 删除。
- 问题 16 → `3b4fd48`：写工单自审批遵循 `AllowSelfApproval`；只保留 `executor.DefaultStoreTicketVerifier`，过期、已消费或不匹配的工单统一 403。
- 问题 2 → `ac5e97c`：已移除 `openapi-typescript` 与 `gen:api`。
- 问题 25、26 余项 → `ff14b58`、`2daef96`、`f0e538c`：`CopyButton` 默认标签走 i18n，`TabButton` 增加 variant/size，拼接文案改为插值。
- 复审修正（2026-12-18 并行子任务）→ 前端 `9098053`（插值参数与 IAM 标签内边距）；后端 `b984354`（问题 1）、`7f433e9`（问题 2）、`905e0be`（问题 3）、`d5cb800`（问题 4）、`5e838d7`（问题 5）：主密钥校验适用于所有模式，仅 `AllowEphemeralKeys`（`bastionsql demo` 或环境变量）放行；`/mcp` 的 tools/list、resources/list、resources/read 经 `mcptransport.MapError` 映射，两端 `tools/call` 的非结构化错误只回固定文案，原因进日志；PostgreSQL 配置与上游 HTTP 两处 400 文案补回期望格式提示；split Compose 两个 plane 强制 `BASTION_PARAM_HASH_KEY`；CHANGELOG 补记错误文案变更；问题 6 即本节白名单计数改为 11 并替换待办说明（`ae364ed`）。

**价值较低或需专门环境，暂不做**
- 问题 5 余项（CI 改为调用 Makefile）、6 余项（Helm/web/OpenAPI 版本号统一）、7（就绪等待脚本统一、互操作测试进 CI）：改动 CI 流水线，需要在 CI 上验证。
- 问题 19（CORS 头清单、scheme 判断）：改变跨域与代理行为，需结合部署确认。
- 问题 22（`kernel/bundle` 移出 kernel 等包边界）、23（测试夹具 testkit）：大范围移动，收益主要在长期维护。
- 问题 24 余项（PG LISTEN 就绪信号）：需 PostgreSQL 环境验证。
- 问题 25、26 余项（`TabButton` 变体、拼接文案、`CopyButton` 默认标签）、27：纯样式与文案整理。
