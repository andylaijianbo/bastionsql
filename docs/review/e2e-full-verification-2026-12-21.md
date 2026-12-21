# BastionSQL 全面端到端（e2e）验证报告

- 日期：2026-12-21
- 基线：`361e136`（main）＋工作区未提交改动（Invocation 日志刷盘、Webhook 丢弃计数、影响分析 `incomplete`、CLI `review impact`/`trace get`、前端 `InvocationOutcome`、Observability 全量校验、Governance 候选卡片等）
- 被测对象：本地 demo 实例 `127.0.0.1:4192`（内存态），验证结束后已停止，端口已释放
- 验证方式：脚本驱动 HTTP / API / MCP / CLI 全功能实测 ＋ 浏览器（Playwright）检查概览、可观测性、治理页面
- 产物位置：`C:\Users\UID02640\AppData\Local\Temp\bsql-verify\`（`e2e_full.py`、`e2e_full2.py`、`e2e_full3.py`、`e2e_full4.py`、`e2e_wh_retry.py`、浏览器截图 `ui_e2e_overview.png`、`ui_e2e_observability.png`、`ui_e2e_governance.png`）
- 相关报告：[基于真实 Dataphin 数据服务 API 的全功能验证报告](dataphin-e2e-verification-2026-12-21.md)（另一轮验证，D-01~D-14）

> 说明：第一~五节记录验证当时（只读验证，未修改仓库代码）的原始结论；第六节记录本轮发现问题的修复结果。第六节写入时已修复并复测，修复前状态保持不变以便追溯。

---

## 一、构建与测试基线

| 项目 | 验证当时结果 |
|---|---|
| `go build` / `go vet` | 通过 |
| Go 单测 | 所测范围 14 个包 164 项全部通过（含 `FlushInvocations`、Webhook 丢弃计数、impact incomplete 等新增测试） |
| 前端 `typecheck` / 单测 / `build` | 通过（88 项单测） |

---

## 二、HTTP / API / MCP / CLI 全功能实测

在 demo 实例上运行了 5 组脚本（共约 230 个断言）。失败项逐条核对后均为脚本假设错误或设计如此，未发现与预期不符的真缺陷：

- `e2e_full.py`、`e2e_full2.py`：72 项，62 通过；10 项失败均为脚本假设问题
- `e2e_full3.py`：27 项，19 通过
- `e2e_full4.py`：11 项，9 通过
- `e2e_wh_retry.py`：5 项，4 通过

覆盖范围：SQL 解析/改写、版本发布、候选审批流、消费者绑定、字段级契约校验（MCP `fields` 越权返回 `BASTION_FIELD_DENIED`）、双平面 MCP（直连模式与消费方网关模式）、写操作幂等键与票据审批、webhook 分发与重试、审计哈希链、影响分析、CLI `review impact` / `trace get` 等。

---

## 三、工作区未提交改动的验证结论（均生效）

1. **Invocation 日志刷盘超时**：`FlushInvocations` 有 2 秒上界，超时映射为 `CodeTimeout`，不阻塞请求。
2. **Webhook 丢弃计数指标**：`bastionsql_webhook_events_dropped_total` 在 `/metrics` 上带 HELP/TYPE 暴露，当前值 0；队列溢出分支由 Go 单测 `TestWebhookQueueOverflow` 覆盖。
3. **影响分析 `incomplete` 标记**：API 返回 `incomplete:false`；为 true 时的告警分支由 `observation_test.go` 覆盖，浏览器中确认不完整时段才显示"该时段的调用记录不完整"。
4. **CLI**：`review impact` 在 `Incomplete=true` 时打印警告；`trace get` 查不到记录时报 `no retained invocation`。
5. **前端 `InvocationOutcome` 统一徽章**：Overview 与 Observability 中 Allowed=绿、Denied=琥珀、Error=红，实测计算样式一致；筛选器（allow/deny/error/全部）行数与后端统计一致（94 / 78% / 92 条审计事件）。
6. **Observability 全量校验（Reconcile）**：正常时页头显示"审计哈希链校验通过"，状态区显示"全量校验 / 校验通过 / 校验时间 / 缺少审计记录的变更 · 0"；用延迟的 fetch 桩验证请求期间按钮禁用、页头徽章隐藏；用持续 503 桩验证约 7 秒（重试 3 次）后显示 `role="alert"` 错误提示并可重试恢复。
7. **Governance 候选卡片**：9 个候选、各状态页签计数正确；展开"查看影响"后渲染 SQL 差异、契约变更（`HTTP/MCP · FIELD_REMOVED · tier`）、受影响的授权（两个消费者绑定）、近 30 天调用方（`demo-ai-assistant, demo-orders-reader`）、应用验收结果；`incomplete=false` 时无告警。浏览器控制台全程 0 错误 0 警告。

浏览器截图：`ui_e2e_overview.png`、`ui_e2e_observability.png`、`ui_e2e_governance.png`。

---

## 四、发现的缺陷与观察项

| 编号 | 问题 | 严重度 | 说明 | 状态 |
|---|---|---|---|---|
| E-01 | 参数校验失败的请求不进调用日志 | 中 | 消费方传错参数（如 `delta` 非整数、缺 `sku`）返回 400 并带 traceId，但未调用 `recordInvocation`（`internal/engine/service.go:251-254`），在活动记录/审计与 `trace get` 中不可见；而执行器阶段的校验错误（如缺 Idempotency-Key）会记为 error。可观测性缺口。 | 已修复 |
| E-02 | SQLite 写行数估算与工单门槛冲突 | 中 | 带 WHERE 的写操作一律估算为 1 行；当 `batchThreshold ≥ 1` 时，多行批量写永远无法凭工单放行（返回 202 并回滚，工单不消费），dry-run 估算 1 与实际影响 3 行不一致。 | 已修复 |
| E-03 | `/api/v1/invocations?traceId=<未知>` 返回 `{"items":null}` | 低 | 与其他列表接口的 `items: []` 不一致；前端用 `?.items || []` 兜底所以页面不受影响。 | 已修复 |
| E-04 | Webhook 测试端点对上游 500 返回泛化 HTTP 500 | 低 | 响应体只有 "Internal server error"，且 `maxAttempts=1` 只发一次，不利于排查。 | 已修复 |
| E-05 | 写工单审批没有对应的领域 webhook 事件 | 低 | 仅审计有记录（`write_ticket.approved`），订阅方收不到 webhook 通知。 | 已修复 |
| E-06 | 数据平面错误方法返回 404 而非 405 | 低 | HEAD/OPTIONS/对 GET 路由发 POST 均返回 404 `BASTION_NOT_FOUND`。 | 已修复 |

---

## 五、未在运行态触发的分支（已由代码与单测覆盖）

- Webhook 队列溢出导致丢弃计数递增（需压满队列；由 `TestWebhookQueueOverflow` 覆盖，指标本身已在 `/metrics` 确认暴露）。
- 影响分析 `incomplete=true` 的告警文案分支（由 `app/observation_test.go` 覆盖）。
- Reconcile 返回 `verified=false` / `verifyError` / `missingGovernanceAudit>0` 的渲染分支（正常状态和请求失败路径均已实测，这些异常数据状态需篡改账本才能构造）。
- CLI `audit verify` 的完整校验（需要本地 `BASTION_MASTER_KEY`）。

---

## 六、缺陷修复记录（2026-12-21）

上表 6 个问题已全部修复并补充回归测试。修复后 `go build ./...`、`go vet ./...` 通过；`go test ./...` 316 个用例、47 个包全部通过；8 个新增回归测试单独复跑通过；`gofmt -l` 无输出。改动未提交。

### 6.1 修复总览

| 编号 | 修复位置 | 回归测试 |
|---|---|---|
| E-01 | `internal/engine/service.go` | `TestConsumerParamValidationFailureIsRecordedInInvocationLog`（`internal/surface/httpconsumer/routes_test.go`） |
| E-02 | `internal/engine/executor/sql_write.go` | `TestSQLWriteExecutorTicketAuthorizesWhereFilteredWrite`（`internal/engine/executor/sql_write_ticket_test.go`） |
| E-03 | `internal/surface/httpcontrol/observability_views.go` | `TestListInvocationsUnknownTraceReturnsEmptyArray`（`internal/surface/httpcontrol/fixes_test.go`） |
| E-04 | `internal/governance/webhook.go`、`internal/surface/httpcontrol/components_webhooks.go` | `TestWebhookSendTestRetriesAndReportsUpstreamStatus`（`internal/governance/webhook_test.go`）、`TestWebhookTestEndpointReportsUpstreamStatusWithRetries`（`internal/surface/httpcontrol/fixes_test.go`） |
| E-05 | `internal/store/sqlstore/ticket_store.go`、`internal/engine/catalog.go` | `TestWriteTicketApprovalPublishesDomainEvent`（`internal/surface/httpcontrol/fixes_test.go`） |
| E-06 | `internal/kernel/errors/errors.go`、`internal/engine/catalog.go`、`internal/surface/httpconsumer/routes.go` | `TestConsumerWrongMethodReturns405WithAllowHeader`、`TestConsumerHeadIsServedByGetRoute`（`internal/surface/httpconsumer/routes_test.go`）；`internal/kernel/errors/errors_test.go` 补充状态码映射 |

### 6.2 修复详情

**E-01 参数校验失败未记录调用**：`ExecuteConsume` 在 `params.CoerceAndValidate` 失败时直接返回 400，没有调用 `recordInvocation`。修复后该处以及同类遗漏的 spoofed actor 参数、smoke 非只读发布两处校验失败，均按 `outcome=error`、错误码取实际 BastionError 码写入调用日志，与 executor 阶段失败的处理一致。验证：缺必填参数请求返回 400 `BASTION_VALIDATION_FAILED`，带 `X-Bastion-Trace-Id`，按该 trace 可查到 1 条 `outcome=error`、`errorCode=BASTION_VALIDATION_FAILED`、consumer 与 API 正确的记录。

**E-02 行数估算与工单门槛冲突**：执行器仅在 `estRows > batchThreshold` 时才校验并使用工单，而 SQLite 方言对带 WHERE 的 UPDATE/DELETE 估算恒为 1。阈值 ≥ 1 时，估算不超过阈值的多行写直接按阈值上限执行、因实际行数超限被回滚，携带审批工单也会被忽略。修复后：请求携带工单时总是校验并消费工单，审批上限取 `max(batchThreshold, 工单 maxEstimatedRows)`，执行器按实际影响行数兜底回滚；无工单时仍按阈值保护。验证：3 行 WHERE 写（估算 1）在阈值 1 下无工单回滚、带 50 行上限工单成功修改 3 行并消费工单。行为变化：估算不超过阈值但携带无效/过期工单的请求，现在会被拒绝（修复前忽略该工单直接执行）。

**E-03 空列表返回 null**：`handleListInvocations` 将存储层返回的 nil 切片直接序列化。修复后在无结果时返回空数组 `[]`，与其它列表接口一致。

**E-04 Webhook 测试端点**：（1）测试投递由 1 次改为与事件投递相同的 3 次重试（`governance.WebhookMaxAttempts`）；（2）传输错误解包 `*url.Error`，避免把可能含密钥的 webhook URL 带进错误信息；（3）上游返回非 2xx 时返回 `BASTION_EXECUTION_FAILED`（HTTP 500），消息为 `Webhook endpoint returned HTTP <code>`，`details` 含 `upstreamStatus` 与 `attempts`，不再落入通用 "Internal server error"；不可达时返回 `Webhook endpoint is unreachable`，具体原因只记服务端日志；webhook 不存在仍为 404。验证：上游持续 500 时实际被调用 3 次，响应体包含上游状态与尝试次数；首次 500 后重试成功的场景恢复返回 200。

**E-05 写工单审批事件**：`ApproveWriteTicket` 更新成功后读取工单并发布 `write_ticket.approved` 领域事件（路由到 `apiId`、`environment`，载荷含 `ticketId`、`requestedBy`、`approvedBy`、`maxEstimatedRows`、`reason`），由 WebhookDispatcher 投递给订阅该事件的 Webhook；审批被拒（自审批、已审批等）不发布。目录缓存订阅端忽略 `write_ticket.` 前缀，避免每次审批都触发全量缓存失效。验证：approve 后事件总线收到事件且字段正确；重复审批 403 且不再发事件。

**E-06 错误方法返回 405**：新增错误码 `BASTION_METHOD_NOT_ALLOWED`（HTTP 405）；目录新增 `AllowedMethods` 查询（GET 路由自动包含 HEAD，支持静态与参数化路径）；数据面 HEAD 请求回退匹配 GET 路由并复用现有无 body 响应分支；路径存在但方法不匹配时返回 405，带 `Allow: GET, HEAD` 响应头与 `details.allowedMethods`，未知路径仍为 404。验证：POST/DELETE/PUT 到 GET 路由返回 405 + `Allow: GET, HEAD` + `BASTION_METHOD_NOT_ALLOWED`；HEAD 返回 200 空 body 且带 ETag；未知路径 404 且无 `Allow` 头。

### 6.3 与 Dataphin 验证报告 D 系列的对应关系

- **D-08（部分修复）**：HEAD 已复用 GET 路由（200）；错误方法（含 OPTIONS）不再返回 404，而是 405 + `Allow`。浏览器 CORS 预检（`OPTIONS` + `Access-Control-Allow-*` 响应头）仍未实现。
- **D-11（部分修复）**：测试发送现在 3 次重试并报告上游状态；4xx 不重试、事件名白名单校验、`invocation.*` 事件、`*` 订阅过滤配置类事件均未改动。
- **D-12（部分修复）**：`/api/v1/invocations` 空结果已返回 `[]`；其余列表接口、304 的 `Vary` 头、`Retry-After` 与 `X-RateLimit-Reset` 一致性未改动。
- **E-05**：补充 `write_ticket.approved` 领域事件，是 D-11 中"事件覆盖不足"的一个具体缺口。
- **E-01~E-03、E-06 的 405 部分**：为全面 e2e 新发现，D 系列无直接条目。

### 6.4 变更文件

- 业务代码：`internal/engine/service.go`、`internal/engine/executor/sql_write.go`、`internal/engine/catalog.go`、`internal/store/sqlstore/ticket_store.go`、`internal/governance/webhook.go`、`internal/surface/httpcontrol/observability_views.go`、`internal/surface/httpcontrol/components_webhooks.go`、`internal/surface/httpconsumer/routes.go`、`internal/kernel/errors/errors.go`
- 测试：`internal/engine/executor/sql_write_ticket_test.go`、`internal/governance/webhook_test.go`、`internal/surface/httpconsumer/routes_test.go`、`internal/surface/httpcontrol/fixes_test.go`、`internal/kernel/errors/errors_test.go`

---

## 七、环境与清理

- 演示实例 `127.0.0.1:4192` 已在验证结束后停止，端口已释放；未对真实 Dataphin 生产环境执行任何写操作。
- 验证脚本、日志与截图位于 `C:\Users\UID02640\AppData\Local\Temp\bsql-verify\`，未写入仓库；仓库内仅新增本报告及第六节所述修复改动（未提交）。
