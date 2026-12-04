# Execution201 总交付清单（G0–G6）

日期 2026-10-13 起。实施者 DeepSeek V4.1 Flash（唯一），依 review200/201 连续执行。本文件是**总交付与证据清单**，随批次更新；完成全部当前可实现内容后才作为最终交付的一部分。

状态含义：`完成(自测)` = 已实做并有本次真实测试记录；`进行中` = 正在实施/自测；`待做` = 尚未开始；`企业待定` = 需要真实企业凭据/网络/合规/规模决策；`已有独立模块` = 存在 foundation 与单测但**未**完成正式接入。

## G0 安全底线与真完成

| 要求 | 状态 | 证据 |
| --- | --- | --- |
| 前三轮 P0/P1、无生产 mock、配置真实生效、执行层上限、SQL 分析、审批/回滚/hash、MCP 通知、工作台模式探测 | 完成（历史） | docs/issues/2026-10-05-g1-106-evidence.md、review-108/113/124/133/136、docs/issues/2026-10-04-productization-phase0-evidence.md；本批次全 unit 792/792 回归 |
| `grep -R "tests/" src/` 为空、无 `DATAAPI_TEST_*` 在 src | 完成 | 本轮再次核对（G2 性能脚本在 scripts/perf，不在 src） |

## G1 正式 Store 与迁移

| 要求 | 状态 | 证据 |
| --- | --- | --- |
| PG Store 与契约一致、迁移/锁/版本校验、append-only | 完成（历史，root 已验收 183） | docs/issues/2026-10-12-productization-review-183-g1-final-root-acceptance.md（默认 PG 217/217、自然 exit0） |
| 备份恢复演练脚本与文档 | 完成（历史） | review-145/149/151/156/158/162 等工具证据 |
| 本轮回归 | 完成(自测) | .cache/review/deepseek-198-store-targeted.log（pg-store/pg-store-snapshot/pg-store-cluster/pg-cluster-jobs 47/47） |

## G2 集群安全化

| 要求 | 状态 | 证据 |
| --- | --- | --- |
| 共享限流、共享认证失败计数、advisory lock 单例任务、发布/回滚跨实例生效、优雅停机 | 完成(自测) | 197 已验收 25/25（.cache/review/deepseek-198-accepted-25-after-fix.log）；198/199 新增 10/10 |
| 任务/健康查询超时后真实停止自有 SQL、不提交、普通预算不被污染 | 完成(自测) | docs/issues/2026-10-13-review-198-task-transaction-cancellation-evidence.md、2026-10-13-review-199-health-write-cancellation-evidence.md |
| 负载测试脚本与基线报告（真实数字） | 完成(自测) | docs/perf/2026-10-13-local-baseline.md + 4 份原始 JSON + docs/issues/2026-10-13-review-191-cluster-load-evidence.md |
| 稳定源完整默认 PG 回归 | **完成(自测)**：连续两轮 249/249 | 根因与修复见下「G2 全量回归根因」。修复后连续两轮全量默认 PG：249/249、0 fail/cancel/skip/todo，258637.5728ms / 243057.5362ms，自然 exit 0，自有 embedded PG 停止并清理临时目录（.cache/review/deepseek-g2-full-after-fix-run1.log、run2.log）。原始失败记录保留：deepseek-g2-full-default-pg.log（248/249）、run2.log（247/249）、deepseek-g2-full-default-pg-serial.log（串行仍 248/249），失败项与单文件复测记录一并保留。 |
| G2 阶段验收 | 待 root | root 集中独立复核 |

## G3 企业身份（review-05）

| 要求 | 状态 | 证据/缺口 |
| --- | --- | --- |
| IdP 适配器（LDAP/AD、飞书、企业微信）实现与契约 | **完成(自测)**（协议/安全边界）；企业真实网络与目录属性 企业待定 | src/server/auth/providers/{ldap,feishu,wecom}.js、role-map.js，经 auth runtime 接入；tests/server/auth-providers-*.test.js（LDAP 含 TLS/注入/空密码/嵌套边界；飞书/企业微信为本地 HTTP 模拟回放，已明确标注为模拟）。容器化 OpenLDAP 真实 bind：见第 10/11 批（suite + CI job 已写；第 11 批起本机用进程内 LDAPS 目录**真实执行**同一套断言，容器 job 仍是最终闸门，`liveVerification` 仍为 `pending`） |
| 角色映射/JIT/停用同步 | **完成(自测)**；企业目录真实验收 企业待定 | src/server/auth/role-map.js、身份同步 job（`identity-sync`，PG advisory 选主；未配置 provider 时 `configured=false`）。**修正**：单机（memory/SQLite）部署下该 job 早期根本没有调度器，`configured=true` 却从不执行；第 9 批起单机模式下进程即单例，任务真实运行 |
| 会话 foundation（cookie/CSRF/Origin/sealer/一次性流程） | **完成(自测)**（已正式接入 HTTP/CLI/工作台） | src/server/auth/session/*、src/server/auth/login-flow/*（单测 tests/server/auth-session-*.test.js、auth-login-flow-*.test.js）；HTTP 接入与 CLI/工作台见本表上方各行证据 |
| **HTTP 会话登录/登出/续期接入** | **完成(自测)** | src/server/auth/runtime.js + src/server/http/index.js：`/auth/providers`、`/auth/login/:providerId`、`/auth/device/start|approve|token`、`/auth/logout`、`/manage/auth/session|renew|logout`；Cookie 会话认证 + CSRF 门；证据 tests/server/auth-http-session.test.js |
| **CLI `dataapi login/logout/whoami`** | **完成(自测)** | src/cli/dataapi.js：设备码登录、0600 令牌落盘、whoami、logout；证据 tests/cli/auth-login.test.js（真实 server + 子进程，含未批准时 pending、批准后领取、重复领取 409） |
| **工作台按会话登录 + 迁移路径** | **完成(自测)** | app.js 采用 HttpOnly 会话 Cookie（`/manage/auth/session`）、写操作带 `X-CSRF-Token`、按 `/auth/providers` 渲染企业登录表单（LDAP 口令 / 飞书企业微信授权跳转）；token 表单保留为显式迁移/开发路径；证据 tests/prd.spec.js ①-b/①-c |
| `auditor` 只读角色 | **完成(自测)** | src/kernel/roles.js 新增 `auditor`；已授权 `/manage/audit`、`/manage/settings`、`/manage/system/jobs`、`/manage/system/health`、`/metrics` 只读，写操作仍 403；证据 tests/server/auth-http-session.test.js |
| PG/sqlite/memory 会话仓储契约 | **完成(自测)** | src/server/store/{memory-session,sql-session}.js + sqlite/postgres/index 装配 + PG 迁移 0006；三后端共用同一契约测试 tests/server/session-store-contract.js（memory/sqlite/PG，含真实登录流），证据 §3.2/3.3 |
| 身份同步 job（角色重算/停用停会话） | **完成(自测)** | src/server/auth/runtime.js `syncIdentities`；经 PG advisory lock 选主（`identity-sync`），未配置 provider 时 `configured=false` 不运行也不虚报；单机模式由 `startJobScheduler()` 直接运行（第 9 批） |
| 单机任务调度与手动触发（review-05 §3） | **完成(自测)** | 单机模式启动本地任务循环（无需 advisory lock：单进程即单例）：`retention-purge`、`identity-sync`、`notification-dispatch` 在 memory/SQLite 下真实运行；`datasource-health`/`cluster-janitor` 仍与协调器绑定（其状态存于集群协调表），未配置即 `configured=false`，如实反映。新增 `POST /manage/system/jobs/:name/run`（`jobs.run`）与 `dataapi jobs run <name>`，未注册或未配置的任务一律拒绝 |
| OAuth 授权码重放拒绝 | **完成(自测)** | `runtime.loginCode`/`oauthComplete` 在向 provider 换取身份**之前**先 `flow.claimCode({providerId, tenant, code})`，重放返回 `CODE_REPLAYED`；一次性 code 的消费与一次性 state 的消费在同一条登录路径上 |
| 作者 token 轮换与来源 IP 限制 | **完成(自测)** | `identity.rotateAuthorToken(tokenId, {...})`（同事务签发新摘要并撤销旧 token，可带 `ipAllowlist`/`expiresAt`/`ttlDays`，写审计）＋ `POST /manage/tokens/:id/rotate`；作者 token 签发/轮换均暴露 `ipAllowlist`（服务端既有校验），CLI `dataapi tokens issue|rotate --ip-allowlist a,b` 同步暴露，轮换保留原绑定除非显式替换 |
| 本地/应急账号可整体关闭（Phase 3 验收） | **完成(自测)** | `config.localAccounts`（`enabled` 默认 true 兼容存量、`emergencyAdminOnly`、`emergencyAdminIds` 严格校验）：`enabled=false` 时本地**人员**口令的签发/轮换/认证整体拒绝（只允许走已配置的提供方），`emergencyAdminOnly=true` 时只允许名单内账号；**服务账号不受此策略约束**（由 `serviceTokens` 管其期限），ADR-0028 的两类身份因此不会互相牵连；`/manage/settings` 只读暴露 `localAccountPolicy` |
| 提供方秘密引用环境变量 | **完成(自测)** | `bindPasswordEnv`/`appSecretEnv`/`corpSecretEnv` 在运行时解析为环境值，缺失即启动失败，描述面不返回秘密；证据 tests/server/identity-provider-config.test.js |

## G4 多环境与治理（review-06）

| 要求 | 状态 | 证据/缺口 |
| --- | --- | --- |
| 环境 dev/test/prod 一等公民、跨环境拒绝 | **完成(自测)** | 每环境 active 指针（`apis.activeReleases`，legacy `activeReleaseNo` = prod 指针）；candidate/approval/release/activation/binding/datasource/invocation 均带 environment；`getActive(apiId, environment)`；`/svc/...` 固定 prod、`/svc/{env}/...` 按路径选环境；跨环境数据源在 propose 即 Blocked；PG 迁移 0009 把旧数据的 prod 指针与列补齐；证据 tests/server/environment-approval-gate.test.js |
| 版本化审批策略文件 | **完成(自测)** | 严格 schema/稳定 rule id/requiredRole+requiredCount/environment 作用域，不能关闭或放宽内建硬规则、不能改内建审批角色；`governance.approvalPolicyFile` 启动即加载，非法/未知启动失败；服务端改用 `evaluatePolicy` 计入 `risk.policyHash`，`approve`/`activate` 按 requiredCount 计不同审批人、策略变化使旧审批 stale；`GET /manage/settings` 只读暴露 version/hash/source（不返回规则）；证据 tests/server/governance-policy-integration.test.js、tests/server/governance-review40.test.js |
| 影响分析 | **完成(自测)** | `publication.impact()` 从真实 Store 计算字段/路由/数据源/limits 变化与受影响 bindings/consumers，按团队隔离（非本团队非 admin 拒绝）；`GET /manage/candidates/:id/impact`；工作台评审页「影响分析」面板空/失败/已加载三态；证据 tests/server/governance-impact-integration.test.js、tests/prd.spec.js |
| consumer 凭据到期/轮换/lastUsedAt | **完成(自测)** | 每个凭据强制有界未来 expiresAt（默认 90 天/最大 365 天，过去/超界/非法日期拒绝）；轮换同一事务签发新摘要并撤销旧凭据；证据 tests/server/credential-ttl.test.js |
| 通知 outbox/SLA/死信 | **完成(自测，真实接收方待定)** | 三后端 `notifications` 命名空间（PG 迁移 0008）+ 唯一幂等键 + 有界重试/指数退避 + 显式 dead；`notification-dispatch` 由 PG advisory lock 选主（单机直跑）；渠道仅 webhook 且沿用数据源白名单（仅回环允许 http），其它类型启动即拒绝；默认关闭；`GET /manage/notifications` 暴露统计与死信；证据 tests/server/notification-outbox.test.js。真实接收方与升级规则待决策 |
| MySQL 适配器 | **完成(自测)** | src/server/datasource/adapters/mysql.js（参数绑定/只读事务/server timeout/maxRows+1 截断/TLS，禁止 multiStatements 与调用方覆盖连接选项）；本机隔离启动的真实 MySQL 安全套件 11/11（.cache/review/final2-mysql.log）；MySQL 是路线图必选验证，已完成 |

## G5 可观测、合规与运维（review-07）

| 要求 | 状态 | 证据/缺口 |
| --- | --- | --- |
| `/metrics` 暴露指标 + 授权边界 + 告警示例 | **完成(自测)**；限流计数本轮补接线 | docs/issues/2026-10-13-review-07-metrics-serving-evidence.md、docs/ops/*.yml、4 项单测 + 1 项真实 PG 测试。**修正**：`rate_limit_hits_total` 早期只声明不自增（`recordRateLimitHit` 无调用者），`docs/ops/alert-rules-example.yml` 的限流告警因此永不触发；本轮把 `servingMetrics` 注入执行服务，在真实限流判定处按 `allowed`/`limited` 记录，见第 9 批 |
| 结构化 JSON 日志 + traceId 关联 | **完成(自测)** | 受控字段集、脱敏、traceId 的 `createStructuredLogger` 已接入运行时：HTTP 每请求一条 `http.request`（code/phase/route/method/status/durationMs/traceId/outcome/environment），`x-request-id` 合法则回显、否则生成；启动 `server.listen`；记录无自由文本、日志失败不影响请求；证据 tests/server/structured-logging-runtime.test.js |
| 可选 trace adapter 接口（review-07 §1、ADR-0035） | **完成(自测)** | `src/server/operations/tracing.js`：外部适配器契约（`name`/`describe`/`startRequestSpan`/`shutdown`）、默认真 no-op（`exporting:false`，不谎称有 span 出进程）、只接收已交付形态（trace id 桶、route 桶、method、environment、status/outcome/duration，不含 SQL/参数/token/数据源/消费者/绑定）、适配器启动期校验、单请求失败不影响请求；未配置即 no-op。第 9 批 |
| 审计哈希链写入与验证、`dataapi audit verify/export/checkpoint` | **完成(自测)** | 每行写入 sequence/prevHash/hmac（与业务同事务，密钥由实例密钥派生且不入表）；CLI 三命令已实现，篡改行报 `reason=hmac`、删除尾部对照外部 checkpoint 报 `reason=tail-deleted` 且退出 1；证据 tests/server/audit-store-chain.test.js、tests/cli/audit-chain.test.js |
| 密钥版本与轮换、CLI 重加密 | **完成(自测)** | `secrets.keyRing` 严格校验（值只允许环境变量名）；`src/server/store/key-ring-crypto.js` 版本化信封 + legacy 读取；`dataapi keys status|rotate` 与 `POST /manage/keys/rotate`，快照比较避免覆盖并发 PATCH，可重跑；真实演练 tests/cli/keys-rotation.test.js（v1→v2、重启后仍可读、损坏行如实 failed 且不丢弃）。审计链密钥不随 ring 轮换 |
| 部署产物（Dockerfile/Compose/Helm/手册）、供应链报告 | **本地可实现部分完成(自测)**；容器实际构建 待 CI 环境 | deploy/Dockerfile、docker-compose.yml、**deploy/helm/dataapi-studio（Phase 5 要求的最小可用 chart：Chart.yaml/values.yaml/README 与 deployment/service/configmap/serviceaccount/pdb/servicemonitor 模板；`runAsNonRoot` + `readOnlyRootFilesystem` + drop ALL + RuntimeDefault seccomp、只写 `/tmp/dataapi`；startup/readiness `/readyz`/liveness `/healthz` 三探针；`maxUnavailable:0` 滚动升级；秘密只经 Secret 引用、配置文件里只写秘密名，与 Compose 对齐）**、studio-server.example.yaml、docs/ops/deployment.md、CI job 已写；**本环境无容器引擎，Dockerfile/Compose 未在本机构建未运行**（如实记录，未虚构 CI 成功）。容器无关的本地干净环境演练 `scripts/deploy-drill.js`（启动→/readyz→真实管理调用→停止→WAL 感知备份→重启保留数据→新目录恢复并校验审计链，约 2.6s；实测发现并修正只复制主库漏 WAL 的真实缺陷）。供应链显式官方 audit 源**真实跑通**：lock 一致、SBOM 37+9、npm audit clean(0)、exit 0（.cache/review/supply-chain-final.log）；镜像不支持 audit 的原始失败记录保留（supply-chain-165.log，exit 2） |
| 威胁模型 + 渗透测试 | 威胁模型 **完成(自测)**；渗透测试 企业待定 | docs/security/threat-model.md（实际资产/边界/滥用与措施，逐项对应仓库内已实现控制）；docs/security/supply-chain-threat-model.md。真实 penetration test 需企业环境，未宣称已通过 |

## G6 协议与工作台（review-08）

| 要求 | 状态 | 证据/缺口 |
| --- | --- | --- |
| MCP 服务（tools/list、tools/call、审计、字段权限） | 完成（模块） | src/server/mcp/index.js + tests/server/mcp.test.js |
| MCP 版本矩阵/会话/多语言真实客户端/跨实例通知 | **完成(自测)** | 版本矩阵 2026-07-28 + 2025-06-18/2025-03-26/2024-11-05；initialize 协商、Mcp-Session-Id 绑定单一 consumer+environment、GET SSE 流、DELETE 终止、notifications/initialized 202、真实 tools/list_changed；跨实例通知经 PG LISTEN/NOTIFY（store.createChangeChannel）：B 实例改 binding，A 实例的流收到通知（tests/integration/pg-mcp-cross-instance.test.js）。**修正**：此处曾把「纯标准库 Python 客户端」当作官方 SDK 客户端，实际两个官方 SDK 客户端与 `server/discover` 现代协商是本轮补齐的（见下两行） |
| MCP 官方 SDK 客户端互通（review-67 item1/2） | **完成(自测)** | 服务端新增 `server/discover`（`src/server/mcp/index.js`，现代版本专用，返回 `supportedVersions`/`capabilities.tools.listChanged`/`_meta` 服务器信息），HTTP 层把它与 `initialize` 一样视为建连请求（`src/server/http/index.js`）；官方 TS 客户端 `tools/mcp-client`（`@modelcontextprotocol/client` 2.3.1，`versionNegotiation: { mode: { pin: "2026-07-28" } }`）与官方 Python 客户端 `tools/mcp-python-client`（`mcp==2.3.0`）真实连接并覆盖 list/call/error/订阅/关闭；原手写 stdlib 客户端保留为第三个独立实现。第 9 批 |
| MCP 变更通知覆盖 activation/rollback | **完成(自测)** | `broadcastToolsChangedByApi(apiId, environment)` 在 activation 与 rollback 成功后向该 API 的全部 consumer 广播 `notifications/tools/list_changed`（跨实例经既有 change channel），binding 创建/撤销路径不变；第 9 批 |
| OpenAPI 生成（按 consumer binding 过滤） | 完成（模块） | src/server/catalog/openapi.js + 校验器安装记录 docs/issues/2026-10-04-productization-openapi-validator-install.md |
| OpenAPI 示例可运行（review-08 §3） | **完成(自测)** | `x-dataapi-example-execution` 不再写 `pending-service-integration` 占位：`validateHttpExample` 对生成的 curl 逐项校验（URL 只允许 `$DAPI_BASE_URL` 占位、GET/HEAD 不得带 `-X`、方法必须与 operation 一致、凭证只能来自 `$DAPI_CREDENTIAL`），据实给出 `{status:"validated"}` 或 `{status:"invalid", reason}`；并有一条真实端到端用例把**运行中部署**发布的命令取回来原样执行（tests/server/openapi-example-execution.test.js），另见 ADR-0036 附录与 docs/ops/deployment.md §10 |
| 服务端模式版本差异以候选真实基线为准（review-08 §4） | **完成(自测)** | `GET /manage/apis/:id` 返回候选 `baseReleaseNo` 指向的 `baseReleases`；`app.js` 服务端分支用它作为 `compareBase`（含 `releaseNo`/`definitionHash`），无基线时明示「无对比基线：未取得上一版本」而不是报「0 项变化」；tests/server/change-base-release.test.js + tests/prd.spec.js Test 18 |
| 调用统计（Phase 6） | **完成(自测)** | `GET /manage/invocations/summary?days=&apiId=&consumerId=&outcome=`：按 API/消费者/结果聚合真实记录，明示窗口（`window.days/since/until`）、读取条数、是否被上限截断（`maxRows`/`truncated`）与被省略的组数（`omitted`）；可见范围与记录列表完全一致（跨团队 API 直接 403，非本团队不返回空统计）；工作台调用页新增统计面板；tests/server/invocation-summary.test.js + tests/prd.spec.js Test 19 |
| 工作台各页真实数据、错误展示、全角色 Playwright | **完成(自测)** | tests/prd.spec.js 增补会话登录/登出、企业登录表单、全角色矩阵（developer-owner、两个不同团队 reviewer、api-admin、platform-admin、auditor）与横向隔离；**全套 29 passed**（第 9 批新增 Test 18/19） |

## 批次进度

| 批次 | 内容 | 状态 |
| --- | --- | --- |
| 第 1 批 | review198/199（任务/健康真实取消）+ review191（真实性能基线） | 完成(自测)，见各证据 MD |
| 第 2 批 | review-07 §1 指标接入与 `/metrics` 边界 | 完成(自测)，见 2026-10-13-review-07-metrics-serving-evidence.md |
| 第 3 批 | G3 身份/会话正式接入：三后端 Sessions/OneTimeStore、HTTP 会话与设备码、CLI login/logout/whoami、auditor、identity-sync | 完成(自测)，见 2026-10-13-review-202-g3-identity-session-evidence.md |
| 第 4 批 | 单元 flake 真实根因修复、G3 工作台会话登录、G4 凭据 TTL/轮换与提供方秘密引用、G5 审计链持久化+CLI+部署产物+供应链实跑、G6 MCP 协商/会话/双客户端与全角色 Playwright | 完成(自测)，见 2026-10-13-review-203-g4-g5-g6-batch-evidence.md |
| 第 5 批 | 密钥轮换 CLI + 真实演练、通知 outbox（幂等/重试/死信/白名单/真实投递）、跨环境审批门槛、MCP 跨实例通知、Python 标准客户端、部署演练脚本与 CI 补齐（PG 套件 264→383） | 完成(自测)，见 2026-10-13-review-204-remaining-gates-evidence.md |
| 第 6 批 | 完整 dev/test/prod 环境维度（分环境 active 指针、release/activation/datasource/invocation 带环境、`/svc/{env}`、跨环境数据源拒绝）、飞书/企业微信机器人通知渠道、官方 MCP SDK 标准客户端互通（并据其请求补 2025-11-25 版本）、真实内嵌 MySQL 验收（11/11，MD5 校验）、原生 SQLite 版本入供应链报告（review-165）、容器 CI job | 完成(自测)，见 2026-10-13-review-205-environment-and-interop-evidence.md |
| 第 7 批 | 版本化审批策略文件正式接入运行服务（配置/启动校验/settings 只读暴露/requiredCount 计不同审批人/策略变化 stale/硬规则不可放宽）、变更影响分析导出到服务与工作台、结构化 JSON 日志接入运行时（每请求 traceId 关联） | 完成(自测)，见 2026-10-13-review-206-policy-logging-impact-evidence.md |
| 后续 | 容器实际构建（本机无引擎，CI 有）、企业身份真实网络与凭据、审批升级规则与真实接收方 | 待环境/决策 |

## 本批次回归（2026-10-13 review-202）

- 全单元：792/792，0 fail/cancel/skip/todo（.cache/review/deepseek-g3-unit-full2.log）。
- 全量默认 PG：264/264，0 fail，235947.849ms，自然 exit 0，自有 embedded PG 停止并清理临时目录（.cache/review/deepseek-g3-pg-full.log）。
- PG 存储/迁移/就绪/会话定向：37/37（.cache/review/deepseek-g3-pg-store.log）。
- 新增测试：session-store 契约（memory/sqlite）、PG session-store 契约、HTTP 身份会话、CLI 登录。

## G2 全量回归根因（2026-10-13）

- 现象：全量默认 PG 两次分别 248/249、247/249，失败项不同；把测试文件串行（`--test-concurrency=1`）**仍然** 248/249，说明不是并发过载。
- 根因（已定位）：`pg-server-startup` 的 CLI 服务器用例用**固定墙钟延迟**注入 SIGTERM/SIGINT（1000ms / 800ms / 500ms）。而 CLI 在第一个 await 之前就注册了信号处理器（这样初始化期间的信号会取消启动而不是丢失），所以只要真实启动耗时超过该固定延迟，信号就在初始化中途到达：进程按设计干净退出，却**永远不会打印** `Studio Server listening on`，随后 `waitForLine` 30s 超时失败。这是触发器设计缺陷，不是预算不足，也不是产品行为错误。
- 修复（保持全部断言与真实信号路径）：测试预加载 `tests/integration/helpers/cli-signal-inject.js` 新增可选 `DATAAPI_CLI_TEST_SIGNAL_ON_LISTENING=1`——通过只读观察本进程 stdout，在真正写出 `Studio Server listening on` 之后才发出信号；最小等待时间与「信号监听器已存在」两个既有条件不变。只对「启动完成后再关闭」的四处用例启用；**故意在初始化中途发信号**的用例（`a signal during initialisation cancels the start…`，仍断言绝不 listening）保持原样，未放宽。
- 证据：该文件连续三轮 21/21（无失败）；修复后全量默认 PG 连续两轮 249/249、自然 exit 0。未延长任何超时预算、未删除或跳过任何断言。原始失败日志全部保留。

## 本批次回归（2026-10-13 review-206）

- 全单元：817/817，0 fail/cancel/skip/todo（.cache/review/policy-unit3.log；接入前基线 807/807 见 policy-unit1.log）。
- 全量默认 PG：383/383，0 fail，278214.4958ms，自然 exit 0，自有 embedded PG 停止并清理临时目录（.cache/review/policy-pg.log）。
- Playwright：27 passed（.cache/review/policy-playwright.log）；影响面板定向 1 passed（.cache/review/policy-playwright-impact.log）。
- MCP 标准客户端互通复跑：3/3，exit 0（.cache/review/policy-mcp-interop.log）。

新增测试：governance-policy-integration（6）、structured-logging-runtime（2）、governance-impact-integration（2）。

## 需要最终决策（企业/用户）

1. 飞书/企业微信网络与回调条件；是否列为必选。
2. LDAP/AD 具体属性与组结构、是否强制 LDAPS。
3. 规模与容量目标（团队/API 数、峰值 QPS、业务库类型数量）。
4. 合规（审计保留年限、SIEM 导出、等保/内控）。
5. 首批真实试点团队与业务场景。
6. 任务事务默认预算与业务 SLA 的关系；是否需要更强的中途取消。
7. 指标/告警的真实 SLO 阈值与抓取/告警栈落点。

## 纪律

不提交/push/部署，不安装全局环境，不对外发送真实通知，不操作未知进程或资源；本机策略拒绝的清理按原样保留并如实记录（本轮自己两个 embedded PG 临时目录已确认无进程）。

## 第 8 批：review-207 统一修订（R207-01..R207-19）

日期 2026-10-13。主代理统一评审提出 19 项；本批为单一修订批次，实施者连续实现并自测。逐项改动、真实命令与失败/复跑记录见
`docs/issues/2026-10-13-review-207-batch-delivery.md`。

| 批次 | 内容 | 状态 |
| --- | --- | --- |
| 第 8 批 | R207-01 身份同步真实提供方契约（持久外部关联、refreshIdentity、有界未知状态、同事务审计） | 完成(自测) |
| 第 8 批 | R207-02 人员/服务账号 kind、静态 token 严格到期、来源 IP、迁移窗口可关闭 | 完成(自测) |
| 第 8 批 | R207-03 approve/activate 当前审批人+当前策略重查；提案后换策略即 stale | 完成(自测) |
| 第 8 批 | R207-04 回滚跨环境拒绝、当前策略风险、数据源环境不可迁移与执行前环境校验 | 完成(自测) |
| 第 8 批 | R207-05/R207-19 审计保留签名边界、链头/完整性、坏 checkpoint 拒绝、CLI 退出码 | 完成(自测) |
| 第 8 批 | R207-06 通知白名单/重定向/业务码、邮件渠道（需 SMTP transport）、长期未使用提醒 | 完成(自测)；真实收件人 企业待定 |
| 第 8 批 | R207-07 现代 MCP（meta/头一致、Origin、2025-11-25、subscriptions/listen、清理） | 完成(自测) |
| 第 8 批 | R207-08 真实 Store OpenAPI 端点+真实校验器、旧 catalog 字段/期限/Denied 修复 | 完成(自测) |
| 第 8 批 | R207-09 工作台服务器策略/Token 策略面板、环境选择与会话清理 | 完成(自测) |
| 第 8 批 | R207-10 SQLite 版本化迁移、升级/高版本拒绝；部署演练实测 | 完成(自测)；容器构建 企业待定 |
| 第 8 批 | R207-11 identity/session 严格配置、serviceTokens、密钥 env 具名解析 | 完成(自测) |
| 第 8 批 | R207-12 策略 ADR 引用校验+仓库检查、ADR-0030 环境模型、0033/0034 编号对齐、ADR-0037 | 完成(自测) |
| 第 8 批 | R207-13 错误响应/日志/响应头同一 traceId | 完成(自测) |
| 第 8 批 | R207-14 轮换原子条件重加密 + 同事务审计 | 完成(自测) |
| 第 8 批 | R207-15 SQLite 有序迁移（含失败回滚） | 完成(自测) |
| 第 8 批 | R207-16 企业登录 state 消费与共享失败限流 | 完成(自测) |
| 第 8 批 | R207-17 设备码工作台确认、cookie 写 CSRF、服务账号不可确认设备码 | 完成(自测) |
| 第 8 批 | R207-18 统一 authorize(action,resource) 授权表（ADR-0037） | 完成(自测) |

本批回归：unit 833/833（新增 16+2 项）；PG 383/383（复跑；首次 transfer 清理超时单独运行与复跑均通过，原始失败日志保留）；Playwright 27 passed；deploy-drill 3496ms 通过；policy-adr 检查 exit 0。

## 第 9 批：缺口收口（2026-10-16）

日期 2026-10-16。本批**不是**在新功能上继续加码，而是把上表里「文档称完成、源码实际缺失」的条目真正补齐，并**修正被高估的行**（修正处已在上表内以「**修正**」标出）。逐项改动、真实入口与证据见
`docs/issues/2026-10-16-gap-closure-batch-evidence.md`。

| 内容 | 状态 |
| --- | --- |
| MCP 现代协议：`server/discover` 真实实现并放行首请求；官方 TS 客户端（`@modelcontextprotocol/client` 2.3.1，pin 2026-07-28、无回退）与官方 Python 客户端（`mcp==2.3.0`）真实互通，覆盖 list/call/error/订阅/关闭；手写 stdlib 客户端保留为第三个独立实现 | 完成(自测) |
| MCP 变更通知覆盖 activation 与 rollback 的全部绑定 consumer；现代订阅断开后服务端资源真的归零 | 完成(自测) |
| 单机模式真实任务调度（`retention-purge`/`identity-sync`/`notification-dispatch`；health/janitor 仍属集群协调，如实标注）+ 手动触发 `POST /manage/system/jobs/:name/run` 与 `dataapi jobs run` | 完成(自测) |
| 授权码重放接线（`loginCode`/`oauthComplete` 在 provider 之前消费 code）；作者 token 轮换与 `ipAllowlist` 暴露；`localAccounts` 本地/应急账号整体关闭 | 完成(自测) |
| 限流指标两侧真实自增（告警示例可触发）；Helm chart；可选 trace adapter 接口（默认真 no-op、自述未导出） | 完成(自测)；~~容器渲染 企业待定~~ → 第 11 批已用真实 Helm 二进制 `lint`/`template` 渲染并校验；`helm install` 到集群仍待真实环境 |
| OpenAPI 示例可运行（占位符改为逐项校验 + 真跑运行中部署发布的命令）；服务端变更对比以候选真实基线为准（无基线时明示）；调用统计接口与工作台面板 | 完成(自测) |
| 转移套件清理 flake：先让失败自描述，复现后定位到 `DROP DATABASE ... WITH (FORCE)` 被通用 15s 语句预算取消，改为 DROP 专用预算（未放宽断言、未跳过用例） | 完成(自测) |

本批回归（2026-10-16）：

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| `npm run test:unit` | 基线 867/867；新增测试文件后 **871/871**，0 fail/cancel/skip/todo，自然 exit 0 | `.cache/review/final-unit.log`、`.cache/review/fix-unit.log` |
| `node scripts/run-pg-tests.js --embedded` | 首轮 382/383 **复现清理 flake 并给出真实原因**；定位修复后复跑 **383/383**，0 fail，257391ms，自然 exit 0 | `.cache/review/final-pg.log`、`.cache/review/fix-pg.log` |
| `npx --no-install playwright test` | 31 passed | `.cache/review/final-playwright.log` |
| `node scripts/deploy-drill.js` | 2285ms，exit 0 | `.cache/review/final-drill.log` |
| `node scripts/supply-chain/run.js --audit-registry https://registry.npmjs.org/` | 报告已写，exit 0 | `.cache/review/final-supply.log` |
| `node scripts/check-policy-adr.js` | passed，exit 0 | `.cache/review/final-policy-adr.log` |

新增测试：`auth-code-replay`（3）、`metrics-serving` 限流指标（1）、`openapi-example-execution`（4）、`change-base-release`（3）、`invocation-summary`（4）、`tracing-adapter`（6）、`local-accounts-policy`（3）、`author-token-lifecycle`（3）、`scheduled-jobs-single-instance`（2）、`mcp-python-sdk-interop`（1）、`mcp-sdk-interop`（1）、`deploy/helm-chart`（5）、`prd.spec.js` Test 18/19。

## 第 10 批：部署演练证据 / 密钥来源 / 真实 OpenLDAP 闸门（2026-10-16）

紧接第 9 批，仍是「把缺口真正补齐」而非加功能。逐项改动、真实入口与诚实边界见 `docs/issues/2026-10-16-gap-closure-batch-evidence.md` 第七节。

| 内容 | 状态 |
| --- | --- |
| **R207-10 部署演练补齐为真实发布链路**：`scripts/deploy-drill.js` 用 `embedded-postgres` 起真实 PostgreSQL，注册数据源 → 提案 → 审批 → 激活 → 经 `/svc`（含显式 `/svc/prod/...`）**取回真实行**；再做真实 v1→v2 前向迁移（迁移期间节点仍在服务）、"库版本高于代码" 拒绝启动（实跑 exit 1 并给出文档化原因）、WAL 感知备份 → 新目录恢复 → 校验审计链 → 恢复后**再次调用**该 release | 完成(自测) |
| **官方 Python MCP 客户端在 CI 里被真正安装**：unit job 增加 `setup-python@v5` 与 `tools/mcp-python-client/.venv` 的钉住安装（`requirements.txt`）。缺环境时 `mcp-python-sdk-interop` **报错而不是跳过**，所以不装这一步就不可能绿 | 完成(自测，job 本身未在本机执行) |
| **主密钥来源接口（Phase 5）**：`src/server/operations/master-key-source.js` 定义「来源」契约与两个真实实现（`env` / `file`）加远程扩展点（`external`，本构建不发布适配器）；`secrets.keyRing` 新增 `source`/`file`，两种来源**不可混写**（混写、缺路径、非绝对路径均启动即失败）；来源事实（名称/是否远程，**绝不含密钥材料**）在 `GET /manage/keys` 与 `dataapi keys status` 只读暴露；ADR-0034 补第 8/9/10 条决策，参考配置与 Helm README 记录两种形状 | 完成(自测) |
| **容器化 OpenLDAP 真实 bind 闸门（Phase 3 验收）**：`tests/ldap/openldap-real-bind.test.js` 用 LDAP 自己建目录后要求——正确口令可 bind、错误口令/空口令被拒、用户不存在匹配不到任何条目、停用账号被拒、组变更使**登录路径与同步路径**都改角色、注入字符串匹配不到任何条目；`.github/workflows/ci.yml` 新增 `openldap` job：用仓库既有测试证书（CN/SAN `localhost`，不新增密钥材料、不禁用校验）起真实目录、TLS 就绪探测、按名调用该套件并打印容器日志 | **已写，本机无容器引擎未执行**（首次绿跑才算过闸） |
| **工作流与测试选择自身可检查**：`tests/deploy/workflow-syntax.test.js`（3）解析 `ci.yml`、要求每个 step 恰为 `uses`/`run` 之一、每个 `run` 块过 `bash -n`、并断言 `openldap` job 仍按名调用该套件且设齐该套件自己声明的 5 个变量；`tests/test-runner-selection/selection.test.js` 断言两个数据库 runner 都**不**选这个需要真实目录的套件 | 完成(自测) |

本批回归（2026-10-16，第 10 批）：

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| `npm run test:unit` | **888/888**，0 fail/cancel/skip/todo，自然 exit 0（49.1s） | `.cache/review/ldap-batch-unit.log` |
| `node scripts/run-pg-tests.js --embedded` | **383/383**，0 fail，279547ms，自然 exit 0，自有 embedded PG 已停止并清理 | `.cache/review/ldap-batch-pg.log` |
| `npx --no-install playwright test` | **31 passed**（40.0s），exit 0 | `.cache/review/ldap-batch-playwright.log` |
| `node scripts/deploy-drill.js` | 12 步全部通过（postgres/start/ready/manage/publish/invoke/stop/backup/restart/upgrade-v1/future-schema-refusal/restore），18798ms，exit 0 | `.cache/review/ldap-batch-drill.log` |
| `node scripts/supply-chain/run.js --audit-registry https://registry.npmjs.org/` | 报告已写，exit 0 | `.cache/review/ldap-batch-supply.log` |
| `node scripts/check-policy-adr.js` | `approval policy ADR check passed`，exit 0 | `.cache/review/ldap-batch-policy-adr.log` |
| `node --test tests/ldap/openldap-real-bind.test.js`（本机无 `DATAAPI_TEST_LDAP_*`、无容器引擎） | **exit 1，3 fail / 0 skip**：套件拒绝被当成通过 | `.cache/review/ldap-nodir.log` |
| `rg -n 'tests/\|DATAAPI_TEST_' src` | 无匹配（G0 约束保持） | — |

诚实边界：本机无容器引擎，`openldap` job 与镜像构建**均未在本机执行**；OpenLDAP 套件里需要目录的那一半同样未执行——它的配置、身份/用户名分离、注入清单与角色规则这一半已由 `tests/server/ldap-openldap-fixture.test.js` 真实执行。真实 AD 目录属性、飞书/企业微信真实网络与回调、真实收件人、容量/合规/试点仍是企业决策，未执行、未虚构。

## 第 11 批：OpenLDAP 闸门与镜像/Helm 校验的通用实现（2026-10-17）

第 10 批留下两个「只能靠容器」的缺口。本批用通用的、可审计的开源实现把它们在本机**真正跑起来**，同时保留 CI 的容器 job 作为最终闸门——不是替代，是让失败早一步暴露。

| 内容 | 状态 |
| --- | --- |
| **进程内 LDAPS 目录**：`tests/fixtures/ldap/in-process-directory.js` 用 `ldapjs-promise@4.0.0`（钉在 `tools/ldap-directory/`，`npm ci` 隔离安装）起一个**真实 LDAP 服务端** + 仓库既有测试证书，实现 bind（错误/空口令一律 49）、add/del/modify、search（base/one/sub 三种 scope、真实 filter 求值、RFC 4511 属性选择）。它服务的就是 `tests/fixtures/ldap/openldap-directory.js` 这一份目录定义 | 完成(自测) |
| **真实 bind 套件改为双模式、永不 skip**：设齐 `DATAAPI_TEST_LDAP_*` → 走容器（**闸门**）；一个都不设 → 起进程内目录跑同一套断言；**只设一部分 → 直接失败**，绝不静默回退。本机实跑 3/3 通过，日志首行记录 `directory mode: in-process` | 完成(自测) |
| **修掉两个真实的 ldapjs 缺陷**：(1) `res.send(object)` 会把条目键小写后与请求属性名**原样**比较，导致 `employeeNumber`/`employeeType`/`displayName` 全部返回 `[]`（wire 上的 BER 是对的）；改用 `SearchEntry` 实例并自己做属性选择。(2) `add-request.js` 在 handler 之前就把**每个属性名小写**，所以客户端写入的原始大小写根本到不了目录；目录现在按 schema 恢复规范拼写（`employeeNumber` 等）。第二个缺陷是被 `tests/server/ldap-in-process-directory.test.js` 抓出来的 | 完成(自测) |
| **目录本身也要被检验**：`tests/server/ldap-in-process-directory.test.js`（7 项）直接对服务端断言——TLS 校验真的生效（不信任 CA 的客户端必须连不上）、bind 由条目自身口令决定且空口令不是匿名成功、三种 scope、filter 求值（含 `alice*` 与转义后 `alice\2a` 的区别）、属性大小写与「凭据不外泄」、修改双向可见、非叶子删除 66 / 缺失条目 32。没有它，一个「任何口令都接受、任何搜索都返回全部」的假目录也能让真实 bind 套件变绿 | 完成(自测) |
| **真实 Helm 校验**：`tools/helm/install.js` 按平台下载 `helm v3.16.4` 并**先校验发布方 sha256**（六个平台的摘要都钉在文件里），装到 `tools/helm/bin`（git-ignored），不碰全局环境、不依赖 PATH。`tests/deploy/helm-render.test.js`（9 项）跑 `helm lint` 与 `helm template`，把渲染出的 ConfigMap 里的 `studio-server.yaml` 喂给服务端自己的 `normalizeServerConfig`，并核对端口/探针/命令/`secretKeyRef`/安全上下文/两条 `fail` 护栏 | 完成(自测) |
| **镜像定义按指令流检查**：`tools/dockerfile/` 钉 `dockerfile-ast@0.7.1`；`tests/deploy/dockerfile.test.js`（6 项）解析 `deploy/Dockerfile`，核对基础镜像固定、依赖层先于源码层且 `--omit=dev --ignore-scripts`、单一非 root `USER` 在最后一个 `RUN` 之后、端口/卷声明、`ENTRYPOINT` 是 CLI 真会分派的 `server start`、以及 `HEALTHCHECK` 探的端口。**这一步查出一个真实缺陷**：健康检查探 `DATAAPI_PORT`，而服务端只读配置里的 `listen.port`（无人读这个变量）——已改为字面 `4174` | 完成(自测) |
| **工具本身可审计**：`tests/deploy/tool-provenance.test.js`（3 项）要求每个 `tools/*` 都有 manifest + lockfile + 隔离安装脚本、依赖是**精确版本**且与 lock 一致、下载类工具（helm）每个平台都有 sha256；并断言 `ldapjs-promise`/`dockerfile-ast` **没有**进入项目依赖。`tools/mcp-client` 也补了 `install.js`（`npm ci` 而非 `npm install`，避免 lock 被改写） | 完成(自测) |
| **CI 接线**：unit 与 container 两个 job 都安装上述工具（`tests/deploy/workflow-syntax.test.js` 新增 2 项断言这一点），container job 在 `docker build` 之前先跑这两个不依赖 daemon 的套件 | 完成(自测，job 未在本机执行) |

本批回归（2026-10-17，第 11 批）：

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| `npm run test:unit` | **915/915**（89 suites），0 fail/cancel/skip/todo，自然 exit 0 | `.cache/review/unit-2026-10-17.log` |
| `node scripts/run-pg-tests.js --embedded` | **383/383**，0 fail，exit 0 | `.cache/review/pg-2026-10-17.log` |
| `npx --no-install playwright test` | **31 passed**（41.6s），exit 0 | `.cache/review/playwright-2026-10-17.log` |
| `node scripts/deploy-drill.js` | 12 步全通过，14996ms，exit 0 | `.cache/review/drill-2026-10-17.log` |
| `node scripts/supply-chain/run.js --audit-registry https://registry.npmjs.org/` | exit 0；5 个 target 全部 `audit: clean`，4 个独立工具（dockerfile / ldap-directory / mcp-client / openapi-validator）均被扫描 | `.cache/review/supply-2026-10-17.log` |
| `node scripts/check-policy-adr.js` | `approval policy ADR check passed`，exit 0 | `.cache/review/policy-2026-10-17.log` |
| `node --test tests/ldap/openldap-real-bind.test.js`（无环境变量） | **3/3 通过**，`mode: in-process` | `.cache/review/ldap-inprocess-2026-10-17.log` |
| `node --test tests/deploy/{helm-render,dockerfile,tool-provenance,workflow-syntax}.test.js` | **28/28**（含既有 helm-chart 5 项） | 已含在 unit 915 内 |
| 同上（设齐 5 个变量、无容器） | **exit 1，3 fail / 0 skip**：外部模式绝不假装成功 | — |
| 同上（只设 1 个变量） | **exit 1**，报 `the LDAP environment is incomplete`，不回退 | — |
| `rg -n 'tests/\|DATAAPI_TEST_' src` | 无匹配（G0 约束保持） | — |

诚实边界（本批最重要的一句）：**进程内目录不是 OpenLDAP**。它真实地拒绝错误口令、真实地求值 filter、真实地把组变更反映到下一次读取，因此 bind/搜索/组变更这几条断言在本机是**真跑过的**；但它不经过 OpenLDAP 的 schema、ACL 与自有 TLS 栈，所以 `src/server/auth/providers/ldap.js` 的 `verification.liveVerification` **仍然是 `"pending"`**，只有容器 job 首次绿跑后才可改。同样未执行：`docker build`、`helm install/upgrade` 到真实集群、真实 AD 目录属性。Helm 二进制的来源是 `get.helm.sh` 的发布方 sha256（HTTPS），**未做 GPG 签名校验**——本机取不到 `raw.githubusercontent.com` 的签名文件且 gpg 无密钥，报告如实记录这一点而不声称已验证。

## 第 12 批：review 修复后的 Playwright E2E 复验（2026-10-18）

本批不是新功能：在 15 项 code review 修复与 `/simplify` 清理落地后，对当前未提交工作树（447 条改动，HEAD 仍为 `741e104`）重跑端到端套件，确认工作台与 Studio Server 界面行为没有回归。

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| `npx --no-install playwright test --reporter=list` | **31 passed**（53.1s），0 fail/flaky/skip，exit 0 | `.cache/review/playwright-e2e.log` |
| `npm run test:unit`（同日早些时候，同工作树） | **923/923**，0 fail/cancel/skip/todo，exit 0 | `.cache/review/unit-after-simplify.log` |
| `rg -n 'tests/\|DATAAPI_TEST_' src` | 无匹配（G0 约束保持） | — |

环境：Windows 10 10.0.19045、Node v22.22.1、Playwright 1.61.0、Chromium build 1228、1 worker。服务端请求日志共 399 条：200×347、401×28、403×24、5xx×0，登录与越权断言建立在真实拒绝之上。逐项结果、覆盖矩阵与未执行边界（Firefox/WebKit、移动视口、PG 后端 E2E、真实 LDAP/OIDC、部署链路、限流路径等）见
`docs/issues/2026-10-18-playwright-e2e-verification.md`。

诚实边界：**E2E 不直接覆盖上述 15 项修复**（LDAP 空口令、OAuth code 重放、binding 过期、激活审批团队复核等），它们的证据是单元套件；本批只证明这些改动后界面与 Studio Server 行为无回归。另记录一个非阻塞观察：`tests/helpers/playwright-workspace.js` 只 kill 子进程、不删除 `mkdtemp` 目录，本机已累积 77 个 `%TEMP%/dataapi-pw-*`（不影响正确性，未在本批改动）。
