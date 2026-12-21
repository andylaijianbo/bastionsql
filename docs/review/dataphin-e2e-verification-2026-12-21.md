# 基于真实 Dataphin 数据服务 API 的 BastionSQL 全功能验证报告

- 日期：2026-12-21
- 被测对象：BastionSQL 1.1.0-verify（demo 模式，`127.0.0.1:4190`，内存态）
- 业务负载：真实 Dataphin 数据服务 API `10284 ads_quality_v_claim_ncc_khtj_4sbi_df`（入参 `work_month`、`data_version`，返回 481 行 / 上游上限 100 行），经本地只读桥接服务 `127.0.0.1:18080` 接入为 `http-upstream` 契约 `dataphin-ncc-v2`、`dataphin-ncc-edge` 等
- 原则：本报告只记录 **BastionSQL 自身**的缺陷；Dataphin 上游/桥接的行为差异单独列出，不计入缺陷
- 范围：控制面 API、审批/发布/回滚流程、消费者 HTTP 数据面、MCP 消费端（progressive / direct）、缓存、ETag/304、字段投影与脱敏、限流/熔断、审计链、指标、Webhook、CLI/Studio、角色权限矩阵

---

## 一、缺陷总览

| 编号 | 级别 | 模块 | 标题 |
|---|---|---|---|
| D-01 | 高 | 执行器 | `{param}` 路径占位符触发 panic |
| D-02 | 高 | 执行器 | Dataphin 标准响应包裹无法解析，行数据退化为 `[{}]` |
| D-03 | 高 | 路由编译 | 多 API 同路径/同方法发布后互相覆盖，无冲突检测，目录/OpenAPI 仍对外宣称 |
| D-04 | 中 | 缓存 | `maxEntries` 对小值不生效，实际容量下限约为 64 |
| D-05 | 中 | 数据面 | `maxResponseBytes` 截断后无法继续取数；`pageSize`/`cursor` 在无分页 API 上被静默忽略 |
| D-06 | 中 | MCP | direct 模式工具 Schema 丢失元参数与参数约束（`fields`/`cursor`/`mode`/`pattern`/`default`） |
| D-07 | 中 | 数据面 | `mode=dry-run` 对 `http-upstream` GET 仍真实调用上游并返回数据，与 `sql-read` 行为矛盾 |
| D-08 | 中 | 数据面 | `HEAD` 对 GET 路由返回 404；`OPTIONS` 预检返回 404 且无 Allow/CORS 头 |
| D-09 | 中 | 审计 | 被拒绝（403/409）的调用不进入审计；`/api/v1/audit` 固定 200 条无分页；`/api/v1/audit/verify` 不存在 |
| D-10 | 低 | 目录 | 非法 `env` 在 `_catalog` / `_openapi` / `/svc/...` 三处处理不一致 |
| D-11 | 低 | Webhook | 事件名不校验；4xx 也重试 3 次；`invocation.*` 事件未发布；`*` 订阅收到 `webhook.upserted` |
| D-12 | 低 | 数据面 | 304 响应缺少 200 响应中的 `Vary` 头；`Retry-After` 固定 5 秒，与 `X-RateLimit-Reset` 不一致 |
| D-13 | 低 | 治理 | 风险 diff 盲区、脱敏收窄误报 `RISK_FIELD_WIDENED`、推广/回滚错误信息与幂等性不足 |
| D-14 | 低 | CLI/Studio | 环境选择、draft API kind 展示、`audit verify --server` 被忽略、快照导入签名失败等（前序轮次发现） |

> D-13、D-14 为前序轮次已确认问题，本轮未重复探测，保留以便汇总跟踪；D-01~D-12 为本轮及上一轮基于 Dataphin API 实测确认。

---

## 二、缺陷详情

### D-01（高）`{param}` 路径占位符触发 panic — `internal/engine/executor/http_upstream.go:219`

- **复现**：契约 path 写成 `/api/10284/{work_month}` 形式并发布后调用。
- **现象**：`placeholderRe.FindAllStringSubmatchIndex` 结果在替换时越界，进程 panic。
- **影响**：任意作者可通过路径模板使数据面崩溃（DoS）。路径模板应在编译期解析并校验，执行期不应可 panic。

### D-02（高）Dataphin 标准响应包裹无法解析 — `internal/engine/executor/http_upstream.go:180` `decodeUpstreamRows`

- **复现**：上游返回 Dataphin 数据服务真实格式（`{"code":"200","data":{"data":[...],"total":..."}}` 或外层 `result` 包裹），对真实 API 10284 发起调用。
- **现象**：`rows` 变成 `[{}]`（1 行空对象），`rowCount: 1`，真实 100 行数据全部丢失。
- **预期**：`decodeUpstreamRows` 应至少支持常见包裹（`data.data` / `result.data` / 顶层数组），或在契约中提供显式 rowPath 配置并给出解析警告，而不是静默产出空行。
- **备注**：这是"真实 Dataphin API 直接接入"的首要阻塞点；本轮验证通过桥接脚本做了扁平化才继续。

### D-03（高）路由冲突：同路径同方法多 API 互相覆盖且无任何冲突检测 — `internal/engine/catalog.go:268`

- **复现**：`dataphin-ncc-claim-detail`（rel1）、`dataphin-ncc-gov2`（rel5）、`dataphin-ncc-promo`（rel1）三个均在 `prod` 激活的 API，均为 `GET /dataphin/ncc-claim-detail`。用原 API 的消费者调用该路径。
- **现象**：
  1. `s.exact[routeKey{env, method, path}] = rt` 后者静默覆盖前者（编译顺序决定赢家）；
  2. 原 API 的消费者收到 `403 BASTION_FORBIDDEN`，错误信息却指向 `dataphin-ncc-promo`，并给出误导性的 `request_access` 修复建议；
  3. `/svc/_catalog?env=prod` 仍列出原 API 在该路径；
  4. `/svc/_openapi` 仍以 `operationId: dataphin_ncc_claim_detail` 广告该路径；
  5. 参数化路由（`paramByLen`）同段数多条时仅按参数个数排序，同构路径之间解析顺序任意。
- **预期**：bootstrap/activate 编译期检测同一 `env + method + path`（含参数化归一化后）的冲突并拒绝激活，或明确报"路径被 API X 占用"；至少目录与 OpenAPI 不得广告被遮蔽的 API。当前在 propose / impact / acceptance / activate 全链路均无校验。

### D-04（中）响应缓存 `maxEntries` 对小值不生效 — `internal/engine/cache.go:50`、`:104-108`

- **复现**：API 配置 `cache.maxEntries: 2`、`ttl: 4`；以 24 组不同 `fields` 组合各请求一次（全部 MISS），随后调用缓存 purge。
- **现象**：purge 返回 24 条被清除条目；24 个不同键全部同时驻留，远超配置的 2。
- **原因**：缓存固定 16 个分片；`NewResponseCache` 每分片最小 16，`Put` 每分片最小 4，即有效容量下限 64（甚至默认分片下更高），小配置被向上取整且无提示。
- **影响**：小容量配置下内存占用超预期；运维侧"缓存上限"承诺不成立。建议分片数随 `maxEntries` 缩放，或校验最小值并在配置/保存时报错。

### D-05（中）`maxResponseBytes` 截断不可用；`pageSize`/`cursor` 被静默忽略 — `internal/surface/httpconsumer/routes.go`、`internal/engine/executor/http_upstream.go`

- **复现**：`GET /svc/dataphin/ncc-edge?work_month=2026-12&maxResponseBytes=300`（也试过 200~8000）；`pageSize=5`；`cursor=abc`。
- **现象**：
  1. `maxResponseBytes=300` 时响应体 444 字节 > 预算，`truncated: true`，`rows: 0`；200~8000 区间内要么 0 行要么无意义截断，且没有 `nextCursor`（只有配置了 keyset 分页的 SQL/python API 才生成游标）；`http-upstream` 无任何续取机制。
  2. 上游本来返回 100 行（上游上限）时也恒定 `truncated: true`，但同样无 `nextCursor`，调用方无法区分"被 BastionSQL 截断"与"上游已到顶"。
  3. `pageSize=5` 在 `http-upstream` API 上不生效，仍返回 100 行；`cursor=abc` 在未配置分页的 API 上被静默忽略而非 400。
- **预期**：`truncated: true` 必须伴随可继续的游标或明确的原因码；分页参数不支持时应报错或从契约/Schema 中隐藏。

### D-06（中）MCP direct 模式工具 Schema 不完整 — `internal/surface/mcpconsumer/handler.go:319` `projectDirectTool`

- **复现**：消费端以 direct 模式 `tools/list`，查看 `dataphin_ncc_edge` 工具定义；再用 `fields` 参数调用该工具。
- **现象**：
  1. `inputSchema` 只包含契约 IR 的 `params`，缺少元参数 `fields`、`cursor`、`mode`、`idempotencyKey`、`approvalTicketId`（服务端实际接受 `fields` 并执行了字段投影）；
  2. 参数约束 `pattern`（如 `work_month` 的 `^[0-9]{4}-[0-9]{2}$`）、`default`、`description`、`enum` 之外的约束全部丢失；
  3. progressive 模式 `bastion_invoke_api` 的 `params` 仅为泛型 `object`，模型无法获知必填参数与校验规则。
- **影响**：MCP 客户端（AI Agent）按 Schema 调用会漏传必填参数、无法利用字段投影，且校验失败只能靠试错。`describe_api` 返回的契约完整，但工具 Schema 本身与契约不一致。

### D-07（中）`mode=dry-run` 对 http-upstream 仍真实执行上游 — `internal/engine/executor/http_upstream.go:92`、`internal/engine/executor/sql_read.go:32-33`

- **复现**：消费者调用 `GET /svc/dataphin/ncc-edge?work_month=2026-12&mode=dry-run`；再对 `sql-read` API 做同样调用；验收（acceptance）对 `http-upstream` 强制 dryRun 时也会走到上游。
- **现象**：
  - http-upstream 的 GET 在 `dry-run` 下仍真实打到 Dataphin 上游并返回完整数据，只是跳过缓存（无 `X-Cache`）；
  - `sql-read` 则直接报"不支持的执行模式"。
- **预期**：`dry-run` 语义应统一：要么仅做校验不触达上游（返回计划/展开后的请求），要么明确拒绝该模式。当前行为让"预览/验收不产生副作用请求"的承诺在 http-upstream 上不成立，且会消耗上游配额。

### D-08（中）`HEAD` 返回 404、`OPTIONS` 预检无响应头 — `internal/surface/httpconsumer/routes.go:167`

- **复现**：`curl -I http://127.0.0.1:4190/svc/dataphin/ncc-edge?work_month=2026-12`；`curl -X OPTIONS ... -H "Origin: http://x" -H "Access-Control-Request-Method: GET"`。
- **现象**：HEAD 返回 `404 BASTION_NOT_FOUND`——虽然路由处理器内部写了 HEAD→GET 分支，但路由键包含 method，HEAD 在查找阶段就匹配不到；OPTIONS 返回 404，无 `Allow`、无 CORS 头（`httpx.go:108` 已暴露 `Access-Control-Expose-Headers` 却无预检处理）。
- **影响**：标准 HTTP 健康检查/探活、浏览器跨域调用（若走数据面）失败。GET 应隐式支持 HEAD，或至少对已匹配路径返回 405 + Allow。

### D-09（中）审计覆盖与查询能力不足 — `internal/surface/httpcontrol/observability_views.go:28-35`

- **复现**：
  1. 作者调用 rollback（403）、bob 调用 releases（403）、bob 调用 audit（403）前后对比审计总数：88 → 88，无新增；
  2. `GET /api/v1/audit?limit=10&offset=50&action=...` 查询参数全部被忽略；
  3. `GET /api/v1/audit/verify` 返回纯文本 `404 page not found`。
- **现象**：`handleListAudit` 固定调用 `ListAuditEvents(ctx, 200)`，只识别 `full` 参数，超过 200 条的事件无法翻页查看（链路校验 `verify` 结果内嵌在列表响应中，没有独立接口）；被拒的越权请求（403）与字段拒绝请求没有审计事件，安全审计无法追溯攻击尝试。
- **权限矩阵说明**：admin/author/reviewer/alice 访问 audit 均为 200，bob（viewer）403——此行为与角色设计一致，不算缺陷。

### D-10（低）非法 `env` 参数三处处理不一致 — `internal/surface/httpconsumer/routes.go:40-190`

- **复现**：
  - `GET /svc/_catalog?env=bogus` → 200，空列表（原始值直接传入 `VisibleContracts`）；
  - `GET /svc/_openapi?env=bogus` → 200，返回 **prod** 契约（非法值被归一化为 prod）；
  - `GET /svc/dataphin/ncc-edge?env=bogus&work_month=2026-12` → 404 `No active API route ... (bogus)`。
- **预期**：非法 env 一律返回 400 `BASTION_VALIDATION_FAILED`，或统一归一化，并保持文档一致。

### D-11（低）Webhook 行为瑕疵 — `internal/surface/httpcontrol/components_webhooks.go:86-92`、`internal/governance/webhook.go:288-293`

- **复现**：注册订阅 `["not-a-real-event","invocation.completed"]` 的 Webhook（成功保存）；注册订阅 `*` 的 Webhook 后再创建一个 Webhook；指向 `/bad`（恒 400）与 `/retry`（首次 500 后 200）的触发器。
- **现象**：
  - 事件名不做白名单校验，拼错的事件被持久化且永远不投递；
  - 4xx（400 Bad Request，明确不可重试）仍重试 3 次（`/bad` 收到 3 次请求），浪费配额且对下游不友好；5xx 的 `/retry` 行为正确：同 delivery id，共 2 次尝试；
  - `invocation.*` 类事件未实际发布（文档/命名暗示存在）；
  - `*` 通配订阅会收到 `webhook.upserted` 自身配置类事件（可能是有意，但建议明确文档化）。
- **正常部分**：HMAC-SHA256 签名校验通过，`X-Bastion-Event/Delivery/Signature-256` 齐全，重试间 delivery id 稳定，测试发送单次提交，列表响应中 secret 已脱敏。

### D-12（低）缓存/限流响应头细节 — `internal/surface/httpx/httpx.go:66`

- 304 响应缺少 200 响应中的 `Vary: Accept-Encoding`（ETag 为弱 ETag，属常规实现，仅提示）。
- 429 时 `Retry-After` 固定为 5 秒，与同一响应中的 `X-RateLimit-Reset` 不一致。
- 空列表字段序列化为 `items: null` 而非 `[]`，部分列表接口（如 `/api/v1/apis`）与其它接口不一致。

### D-13（低~中）治理流程问题（前序轮次确认，保留跟踪）

- `internal/governance/impact.go` / `release_flow.go`：风险 diff 盲区——参数 `pattern` 放宽、`required: true→false`、关闭缓存、移除敏感字段均未产生风险项；
- `internal/governance/release_flow.go:63-71`：脱敏由 `partial` 收紧为 `redact` 被误报为 `RISK_FIELD_WIDENED`（实际是收窄），升级为 HIGH / api-admin / R3，阻断正常审批；
- 推广（promotion）错误信息过于笼统且缺失 `baseReleaseNo` 字段；重复回滚无幂等保护；rollback 走新 release 号递增（需在文档明确）；
- 连接被拒（upstream connection refused）被标记 `retryable:false` 且返回 500，而熔断开启后返回 503 `retryable:true`，语义不一致。

### D-14（低）CLI / Studio / 快照（前序轮次确认）

- `api ls` 与 `/api/v1/apis` 的环境选择取最大 ReleaseNo 而非活跃环境；CLI 缺少 `--env` 参数；
- Studio 中仅草稿态 API 的 kind 一律显示为 `sql-read`；
- `audit verify` CLI 忽略 `--server` 参数；
- 快照导入跨实例签名校验失败；
- 验收对 `http-upstream` 强制 dryRun（与 D-07 同源）；
- 指标 facet 维度缺失（面板按 apiId/consumer 下钻不全）。

---

## 三、本轮验证通过的功能（无缺陷）

以下均基于 `dataphin-ncc-edge`（path `/dataphin/ncc-edge`，`version` 4）与真实 Dataphin 数据完成实测：

- **审批发布链路**：author 创建 API → propose → reviewer 审批（risk LOW `RISK_INITIAL_RELEASE`）→ activate → release 1；acceptance 用例通过；rollback 到 v1 生成新活跃版本并可继续递增。
- **消费者凭证与绑定**：绑定 `demo-ai-assistant`（全字段）与 `demo-orders-reader`（投影 `fd_id,fd_number`）生效；未绑定/未知工具/未知资源分别返回 403 / NOT_FOUND / `-32002`；错误凭证 401；consumer token 访问 `/mcp-author` 403；预期消费者不匹配 403 `Credential belongs to a different application`。
- **字段投影与脱敏**：reader 仅见允许字段，`returnedFields`/`omittedFields` 一致；请求被拒字段返回 403 `BASTION_FIELD_DENIED` + `omit_denied_field` 修复建议；全量响应中 `fd_drawback_amount: "***"`、`fd_ncc_no: "N***5"` 脱敏正确；不同投影 ETag 不同。
- **缓存**：MISS→HIT、`Age`、`Cache-Control: private, max-age=4`、`X-Cache`、`Cache-Control: no-store`（dry-run）；TTL 4 秒过期（4.6s 后 MISS→HIT）；新 release/回滚/purge 后 MISS；跨通道共享（MCP `fields=fd_id` 写入、HTTP GET `fields=fd_id` 命中）；author 可 purge、reviewer 403（需 `api:edit`）；`fields` 等参数进入缓存键。
- **条件请求**：`If-None-Match` 命中返回 304 空体，带新 trace/rate 头与安全头；伪造 ETag 返回 200 HIT。
- **参数校验与版本协商**：`work_month=2026-12` 正常；非法格式 400 `BASTION_VALIDATION_FAILED`（含 pattern 说明）；缺失必填 400；未知多余参数忽略；`X-Bastion-Expected-Release: dataphin-ncc-edge@prod#v4` → 200，旧版本 `#v3` 或乱码 → 409 `BASTION_APPROVAL_STALE`；`X-Bastion-Expected-Consumer` 不匹配 403。
- **MCP 消费端**：progressive 模式 `tools/list`（discover/describe/invoke）、`resources/list`、`resources/read`（`bastion://catalog/summary`、`bastionsql://contracts/prod/{apiId}`）、`tools/call`（describe 已绑定/未绑定/不存在，invoke 校验失败、字段拒绝、ExpectedRelease 过期、未知工具 NOT_FOUND）；direct 模式列举与调用；未知方法 `-32601`；非法 JSON `-32700`；旧 protocolVersion 协商到 `2026-07-28`；`GET /mcp` SSE 返回 `200 : bastion-mcp-stream`。
- **可观测性**：`/metrics` 各平面计数增量精确（control 2xx/4xx、data_http 2xx/3xx/4xx、data_mcp 2xx、ops 2xx 含自身抓取、webui SPA 回退 200）；`bastionsql_up{role="all",mode="demo",version="1.1.0-verify"} 1`；`wasm_warmup_ms` 上报。
- **审计链**：admin/author/reviewer/alice 可读（200），bob 403；`full=true` 时 `verified: true`、`missingGovernanceAudit: 0`、`verifyError: null`；字段含 seq/eventId/actorId/action/resourceType/resourceId/summary/metadataJson/prevHash/eventHash/createdAt；最新事件 seq=1 排最前；涵盖 candidate.proposed/approved、binding.upserted、release.activated、api.draft_saved、api.lock_acquired/released、api.cache_purged、release.rolled_back、consumer.status_changed、access_request.submitted。
- **Webhook 基础能力**：创建/列表/删除、author 403（需 `iam:manage`）、测试发送 200、HMAC 校验、5xx 重试 2 次后成功、列表隐藏 secret。

---

## 四、Dataphin 侧观察（非 BastionSQL 缺陷）

- 上游 API 10284 单次最多返回 100 行（`work_month=2026-12` 实际总量 481 行），无分页参数——因此 BastionSQL 的 keyset 分页无法作用于 `http-upstream`，这也放大了 D-05 的影响；
- `work_month=2026-11` 正常；`2026-10` 经桥接返回大量重复行（桥接/上游行为，非 BastionSQL）；
- 桥接脚本未校验 Dataphin 响应体内部 `result.code`（桥接自身待改进点）；
- 真实 Dataphin 生产写操作（克隆/发布/授权/删除）按 Preview-Gated 规则未执行，本轮仅使用只读管理查询与 `execOnRelease` 数据调用。

---

## 五、环境与清理

- 所有验证脚本与临时数据位于 `C:\Users\UID02640\AppData\Local\Temp\bsql-verify\`（`dataphin_bridge.py`、`dataphin-ncc-v2.yaml`、`edge_api.py`、`edge_mcp.py`、`webhook_test.py` 等）。
- 本次会话启动的 `bsql-verify.exe demo`（4190）与 `dataphin_bridge.py`（18080）已停止，端口已释放；临时 Webhook 接收器（18081）在测试脚本内启停并已清理，测试注册的 `wh-verify-*` Webhook 已全部删除。
- 未修改仓库业务代码，未做任何提交或推送；工作区中原有的未提交改动保持原状（该轮验证为只读验证；后续修复改动见第六节）。

---

## 六、全面 e2e 验证发现问题的修复记录（2026-12-21）

在完成上述 Dataphin 实测后，又对同一套实例做了覆盖 HTTP / API / MCP / CLI / 浏览器（概览、可观测性、治理）的全面 e2e 验证，发现 6 个问题，本轮已全部修复并补充回归测试。修复后 `go build ./...`、`go vet` 通过，全量 `go test ./...` 316 个用例（47 个包）全部通过，8 个新增回归测试单独复跑通过；改动未提交。

> 全面 e2e 验证的独立报告见 [e2e-full-verification-2026-12-21.md](e2e-full-verification-2026-12-21.md)，本节保留修复记录摘要。

### 6.1 修复总览

| 编号 | 问题 | 严重度 | 修复位置 | 回归测试 | 状态 |
|---|---|---|---|---|---|
| E-01 | 消费者参数校验失败（400）未写入调用日志，invocation 记录与 `trace get` 均不可见 | 中 | `internal/engine/service.go` | `TestConsumerParamValidationFailureIsRecordedInInvocationLog` | 已修复 |
| E-02 | SQLite `EstimateWriteRows` 对任意 WHERE 写返回 1，`batchThreshold ≥ 1` 时多行 WHERE 写无法用工单放行（202、回滚、工单不消费） | 中 | `internal/engine/executor/sql_write.go` | `TestSQLWriteExecutorTicketAuthorizesWhereFilteredWrite` | 已修复 |
| E-03 | `/api/v1/invocations?traceId=<未知>` 返回 `{"items":null}` 而非 `{"items":[]}` | 低 | `internal/surface/httpcontrol/observability_views.go` | `TestListInvocationsUnknownTraceReturnsEmptyArray` | 已修复 |
| E-04 | `/api/v1/webhooks/{id}/test` 上游 500 时仅尝试 1 次，且返回通用 "Internal server error" | 低 | `internal/governance/webhook.go`、`internal/surface/httpcontrol/components_webhooks.go` | `TestWebhookSendTestRetriesAndReportsUpstreamStatus`、`TestWebhookTestEndpointReportsUpstreamStatusWithRetries` | 已修复 |
| E-05 | 写工单审批无领域/Webhook 事件（`write_ticket.approved` 仅写入审计） | 低 | `internal/store/sqlstore/ticket_store.go`、`internal/engine/catalog.go` | `TestWriteTicketApprovalPublishesDomainEvent` | 已修复 |
| E-06 | 数据面错误方法（HEAD/OPTIONS/POST 到 GET 路由）返回 404，而非 405 + `Allow` | 中 | `internal/kernel/errors/errors.go`、`internal/engine/catalog.go`、`internal/surface/httpconsumer/routes.go` | `TestConsumerWrongMethodReturns405WithAllowHeader`、`TestConsumerHeadIsServedByGetRoute` | 已修复 |

### 6.2 修复详情

**E-01 参数校验失败未记录调用**：`ExecuteConsume` 在 `params.CoerceAndValidate` 失败（以及 spoofed actor 参数、smoke 非只读发布两处校验失败）时直接返回 400，没有调用 `recordInvocation`，失败调用在调用日志和 trace 查询中完全不可见。修复后三处均按 `outcome=error`、错误码取实际 BastionError 码写入调用日志，与 executor 阶段失败的处理一致。验证：缺必填参数请求返回 400 `BASTION_VALIDATION_FAILED`，带 `X-Bastion-Trace-Id`，按该 trace 可查到 1 条 `outcome=error` 的记录。

**E-02 行数估算与工单门槛冲突**：执行器仅在 `estRows > batchThreshold` 时才校验并使用工单，而 SQLite 方言对带 WHERE 的 UPDATE/DELETE 估算恒为 1。阈值 ≥ 1 时，估算不超过阈值的多行写会直接按阈值上限执行、因实际行数超限被回滚，此时即便携带审批工单也会被忽略，调用方陷入 "直接执行被回滚、申请工单又无效" 的死循环。修复后：请求携带工单时总是校验并消费工单，审批上限取 `max(batchThreshold, 工单 maxEstimatedRows)`，执行器按实际影响行数兜底回滚；无工单时仍按阈值保护。验证：3 行 WHERE 写（估算 1）在阈值 1 下无工单回滚、带 50 行上限工单成功修改 3 行并消费工单。

**E-03 空列表返回 null**：`handleListInvocations` 将存储层返回的 nil 切片直接序列化。修复后在无结果时返回空数组 `[]`，与其它列表接口一致。

**E-04 Webhook 测试端点**：（1）测试投递由 1 次改为与事件投递相同的 3 次重试（`governance.WebhookMaxAttempts`），首次 500 后重试成功的情况不再误报失败；（2）传输错误解包 `*url.Error`，避免把可能含密钥的 webhook URL 带进错误信息；（3）上游返回非 2xx 时返回 `BASTION_EXECUTION_FAILED`（HTTP 500），消息为 `Webhook endpoint returned HTTP <code>`，`details` 含 `upstreamStatus` 与 `attempts`，不再落入通用 "Internal server error"；不可达时返回 `Webhook endpoint is unreachable`，具体原因只记服务端日志；webhook 不存在仍为 404。验证：上游持续 500 时实际被调用 3 次，响应体包含上游状态与尝试次数。

**E-05 写工单审批事件**：`ApproveWriteTicket` 更新成功后读取工单并发布 `write_ticket.approved` 领域事件（路由到 `apiId`、`environment`，载荷含 `ticketId`、`requestedBy`、`approvedBy`、`maxEstimatedRows`、`reason`），由 WebhookDispatcher 投递给订阅该事件的 Webhook；审批被拒（如自审批、已审批）不发布。目录缓存订阅端忽略 `write_ticket.` 前缀，避免每次审批都触发全量缓存失效。验证：approve 后事件总线收到事件且字段正确；重复审批 403 且不再发事件。

**E-06 错误方法返回 405**：新增错误码 `BASTION_METHOD_NOT_ALLOWED`（HTTP 405）；目录新增 `AllowedMethods` 查询（GET 路由自动包含 HEAD，支持静态与参数化路径）；数据面 HEAD 请求回退匹配 GET 路由并复用现有无 body 响应分支；路径存在但方法不匹配时返回 405，带 `Allow: GET, HEAD` 响应头与 `details.allowedMethods`，未知路径仍为 404。验证：POST/DELETE/PUT 到 GET 路由返回 405 + `Allow: GET, HEAD` + `BASTION_METHOD_NOT_ALLOWED`；HEAD 返回 200 空 body 且带 ETag；未知路径 404 且无 `Allow` 头。

### 6.3 与第二节缺陷的对应关系

本轮 6 个问题与第二节 D 系列部分重叠，修复范围如下（未列出的部分保持原状态，未在本轮处理）：

- **D-08（部分修复）**：HEAD 已复用 GET 路由（200）；错误方法（含 OPTIONS）不再返回 404，而是 405 + `Allow`。浏览器 CORS 预检（`OPTIONS` + `Access-Control-Allow-*` 响应头）仍未实现。
- **D-11（部分修复）**：测试发送现在 3 次重试并报告上游状态；4xx 不重试、事件名白名单校验、`invocation.*` 事件、`*` 订阅过滤配置类事件均未改动。
- **D-12（部分修复）**：`/api/v1/invocations` 空结果已返回 `[]`；其余列表接口、304 的 `Vary` 头、`Retry-After` 与 `X-RateLimit-Reset` 一致性未改动。
- **E-05**：补充了 `write_ticket.approved` 领域事件，是 D-11 中"事件覆盖不足"的一个具体缺口。
- **E-01~E-03、E-06 的 405 部分**：为全面 e2e 新发现，对应 D 系列无直接条目。

### 6.4 变更文件与验证命令

- 业务代码：`internal/engine/service.go`、`internal/engine/executor/sql_write.go`、`internal/engine/catalog.go`、`internal/store/sqlstore/ticket_store.go`、`internal/governance/webhook.go`、`internal/surface/httpcontrol/observability_views.go`、`internal/surface/httpcontrol/components_webhooks.go`、`internal/surface/httpconsumer/routes.go`、`internal/kernel/errors/errors.go`
- 测试：`internal/engine/executor/sql_write_ticket_test.go`、`internal/governance/webhook_test.go`、`internal/surface/httpconsumer/routes_test.go`、`internal/surface/httpcontrol/fixes_test.go`、`internal/kernel/errors/errors_test.go`
- 验证：`go build ./...`、`go vet ./...` 通过；`go test ./...` → 316 个用例、47 个包全部通过；`gofmt -l` 无输出。
