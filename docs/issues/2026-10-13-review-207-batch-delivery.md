# Review207 批次实现与自测证据（200-207 修订）

日期：2026-10-13。实施者：DeepSeek V4.1 Flash。本文件记录 R207-01..R207-19 的整批实现、真实入口与自测结果；原路线图 G0-G6 的逐条映射见
`docs/issues/2026-10-13-productization-execution-201-master-delivery.md`（本轮已同步更新）。

约定：`完成(自测)` = 有本轮真实命令与日志；`模块完成(自测)` = 逻辑与单测完成，企业外部条件未具备；`企业待定` = 需要真实目录/凭据/网络/合规或正式部署决策。

## 一、逐项修订

| 项 | 改动 | 真实入口 | 证据 |
| --- | --- | --- | --- |
| R207-01 身份同步提供方契约 | `src/server/auth/runtime.js`：`syncIdentities` 遍历持久外部关联（`store.meta` 的 `identity.link/*`），调用各提供方实际实现的 `refreshIdentity`，按组重算角色/团队、停用并吊销会话；未映射组=零角色；状态未知按 `identity.unknownStatusGraceMs`（默认 24h）有界后停用；账号变更与审计同事务（`applyAccountChange`）。提供方查询统一走 `providerById`（登录与同步同一对象）。 | `runtime.syncIdentities()`、`identity-sync` job | `tests/server/review207-fixes.test.js` R207-01；`.cache/review207/deepseek-207-unit-final.log` |
| R207-02 人员/服务账号与静态 token | `src/server/identity/index.js`：账号显式 `kind`（person/service）；`resolveAuthorTokenExpiry` 严格拒绝非法/过去/超界日期；`authenticateAuthor` 对缺失或不可解析的到期时间失败关闭；token 级 `ipAllowlist` 来源限制；人员 token 受 `serviceTokens` 迁移窗口约束（`allowPersonTokens`/`personTokenDeadline`/最大 TTL），`describeServiceTokenPolicy` 只读暴露。 | `/manage/accounts`、`issueAuthorToken`、Bearer 认证 | 同上 R207-02（两则）；`src/server/config.js` `serviceTokens` 严格校验 |
| R207-03 当前审批人与策略 | `src/server/publication/index.js`：`approve` 以当前目录账号决定角色/团队；`activate` 用当前策略重算要求集、拒绝提案后换策略（`candidate.risk.policyHash !== policy.hash`），逐个审批人按当前账号重查（停用/降权/换团队即不计入），并按规则角色过滤；审批记录同时保存角色/团队快照供非目录直建身份回退。 | `POST /manage/candidates/:id/approve`、`/activate` | 同上 R207-03（两则）；`tests/server/governance-policy-integration.test.js` 仍全绿 |
| R207-04 跨环境与当前策略 | `publication.rollback` 要求目标 release 环境等于回滚环境，回滚改用版本化 `evaluatePolicy`；`activate`/`rollback` 校验活动指针目标 release 的环境；`datasource.update` 拒绝改变数据源环境；`execution` 执行前校验数据源环境。 | `POST /manage/apis/:id/rollback`、`/manage/datasources/:id`、`/svc/...` | 同上 R207-04；`tests/server/environment-approval-gate.test.js` |
| R207-05 审计保留签名边界 | `src/server/operations/audit-store-chain.js` 新增 `boundary/verifyBoundary/planPurge` 与按范围跳洞校验；三后端 `auditEvents.purgeOlderThan` 改为在同一事务内校验并按签名边界记录被删 sequence 区间（SQLite `BEGIN IMMEDIATE`、PG 行锁事务、内存单次 mutate），失败整体回滚；`chainHead()`/`getChainStart()` 暴露真实链头与边界。 | 保留任务 `retention-purge`、`dataapi audit verify` | 同上 R207-05；`tests/store-contract/*`；PG `.cache/review207/deepseek-207-pg-final.log` |
| R207-06 通知安全/邮件/未使用 | `createWebhookChannel`：非回环必须显式 `allowedHosts`、拒绝 URL userinfo、禁用重定向（3xx=REDIRECT_REFUSED）、解析飞书/企业微信业务码（非 0 即失败）；新增 `createEmailChannel`（需注入 SMTP transport，未配置即启动失败）；`enqueueReminders` 新增长期未使用凭据提醒（幂等键）。 | `dispatchDueNotifications`、`notification-dispatch` job、渠道构造 | 同上 R207-06、R207-06b；`tests/server/notification-outbox.test.js` |
| R207-07 现代 MCP | `2025-11-25` 归入会话版本；新增 `usesModernTransport`；HTTP 层在方法执行前校验 `params._meta.protocolVersion`（缺失 -32600、不一致 -32020）与 `Mcp-Method`/`Mcp-Name` 头一致性；Origin 不在允许集即 403；现代版本拒绝 GET/DELETE；实现 `subscriptions/listen`（SSE 首个 acknowledged 加真实 `notifications/tools/list_changed`，按 consumer 隔离、断开取消、上限 1000、关闭统一清理）。 | `POST /mcp` | 同上 R207-07；`tests/server/mcp-protocol.test.js`、`mcp-sdk-interop.test.js`、`mcp-python-client.test.js` |
| R207-08 正式 OpenAPI | 新增 `src/server/catalog/service-from-store.js`（以真实 Store 为闭包、绑定 consumer+environment 的窄只读仓储）与 `src/server/catalog/validator.js`（`tools/openapi-validator` 真实校验器）；`GET /svc/_openapi`、`GET /svc/{env}/_openapi` 消费者认证后生成并用真实校验器验证，失败即 5xx；旧 `/svc/_catalog` 增加 binding 状态/到期检查与 Allowed 与 binding 的字段交集，Denied 字段不再暴露。 | `/svc/_openapi`、`/svc/_catalog` | 同上 R207-08；`tests/server/catalog-*.test.js` |
| R207-09 工作台真实状态 | `/manage/settings` 新增 `approvalPolicyRules`（规则 id/角色/人数/环境）、`environments`、`authorization` 能力表、`serviceTokens` 策略；`app.js` 新增审批策略（服务器已执行）与静态 Token 策略面板、环境选择（会话态、登录/登出清空）、评审摘要改为按服务器策略陈述而非 High 二分推断。 | `GET /manage/settings`、工作台设置页/评审页 | 同上 R207-11/R207-18；Playwright `.cache/review207/deepseek-207-playwright-final.log` |
| R207-10 SQLite 运行与部署演练 | SQLite 改为有序版本化迁移（v1 历史保留，v2 追加 sessions/outbox/audit/env/kind/meta），每步事务化、失败回滚、高于代码版本拒绝启动；`isMigrated` 对齐；部署演练脚本实测通过（启动、管理调用、停止、WAL 感知备份、重启、恢复并校验审计链，3496ms）。 | `createSqliteStore`、`npm run drill:deploy` | `tests/server/sqlite-migration-versions.test.js`；`.cache/review207/deepseek-207-deploy-drill.log` |
| R207-11 身份/会话严格配置 | `config.js` 新增 `identity`/`session` 顶层严格校验：未知键、类型、范围、提供方 id 重复/格式、`*Env` 与字面秘密互斥、`idleTtlMs<=absoluteTtlMs`、`sameSite` 枚举；新增 `serviceTokens` 段；会话密钥按 `secrets.secretKeyEnv` 具名解析（保留 `DATAAPI_SECRET_KEY` 回退）。 | `normalizeServerConfig`、服务启动 | 同上 R207-11 |
| R207-12 策略 ADR 与环境 ADR | `governance/policy.js` 支持并严格校验顶层 `adr`（四位编号且 `docs/adr/NNNN-*.md` 必须存在），并计入策略 hash；新增 `config/approval-policy.yaml`（含 `adr: "0031"`）、`scripts/check-policy-adr.js` 与 `npm run check:policy-adr`；补写缺失的 `docs/adr/0030-environment-model.md`；将编号与源码引用对齐（0033=审计链、0034=密钥轮换），新增 `0037` 记录授权表与 api-admin 全局范围。 | `npm run check:policy-adr`、服务启动 | 下节命令；exit 0 |
| R207-13 traceId 关联 | `http/index.js`：请求 traceId 恒定生成并贯穿处理链，`sendError` 用它绑定 KernelError/AuthSessionError/兜底 500 的响应体，与 `x-request-id` 及访问日志同一值。 | 任意失败请求 | 同上 R207-13 |
| R207-14 轮换原子比较更新 | 三后端新增 `datasources.reencryptIfFingerprint(id, fingerprint)`：同一事务/行锁内重读密文、重算指纹、比较、重加密写回；`operations/key-rotation.js` 改用它并在同事务写审计，并发 PATCH 不再被覆盖。 | `dataapi keys rotate`、`POST /manage/keys/rotate` | 同上 R207-14 |
| R207-15 SQLite 有序迁移 | 见 R207-10；迁移注册表 `SQLITE_MIGRATIONS` 有序、每步事务、失败回滚并报 `SQLAPI_STATE_CORRUPT`。 | 打开 SQLite Store | `tests/server/sqlite-migration-versions.test.js` |
| R207-16 企业登录 state/限流 | `runtime.loginCode` 必须先消费一次性 state（与 callback 同一流程）；`http` 对 `POST /auth/login/:provider` 与 `GET /auth/login/:provider/callback` 的失败统一走共享 `authFailureLimiter` 并写安全审计，超限返回 429。 | 企业登录 HTTP 入口 | `tests/server/auth-http-session.test.js`、`auth-login-flow-*`、`auth-session-cookie-csrf.test.js` 全绿 |
| R207-17 CLI 浏览器确认与 CSRF | `POST /auth/device/approve` 与 `POST /auth/logout` 的 cookie 写操作统一要求 CSRF；服务账号 token 不能桥接为人员会话确认设备码；CLI 打印带 `?device=` 的工作台链接；`app.js` 新增设备码确认面板与深链预填。 | CLI `dataapi login`、工作台设置页 | `tests/cli/auth-login.test.js`、`auth-session-cookie-csrf.test.js` |
| R207-18 统一授权表与真实 Store | 新增 `src/server/authorization/index.js`（动作到角色/范围，失败关闭：未知动作、零角色、跨团队、未知团队均拒绝），`/manage` 的审计/设置/通知/任务/健康/密钥读写改用该表；新增 ADR-0037 明确 api-admin 全局范围与契约。环境隔离/审计/MySQL 等真实 Store 覆盖见总清单。 | `/manage/audit`、`/settings`、`/notifications`、`/system`、`/keys` | 同上 R207-18 |
| R207-19 审计完整/可信校验 | 见 R207-05；HTTP `verify/export/checkpoint` 增加 `complete`（是否读到真实链头）、`checkedThrough`、`checkpointHeadMatches`（同位置 hash 一致）；不完整前缀、坏 checkpoint、尾部删除均不得报告 valid=true；`checkpoint` 拒绝为不完整链签名；CLI 依据顶层 `valid` 退出码。 | `GET /manage/audit/verify`、`/export`、`POST .../checkpoint`、`dataapi audit verify` | 同上 R207-19；`tests/cli/audit-chain.test.js` |

## 二、本批真实命令与结果

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| `npm run test:unit` | 833/833，0 fail/cancel/skip/todo，自然 exit 0 | `.cache/review207/deepseek-207-unit-final.log` |
| `node --test tests/server/review207-fixes.test.js` | 16/16（含于 unit） | 同上 |
| `node --test tests/server/sqlite-migration-versions.test.js` | 2/2（含于 unit） | 同上 |
| `node scripts/run-pg-tests.js --embedded` | 383/383，0 fail/cancel/skip/todo，自然 exit 0；自有 embedded PG 停止并清理 | `.cache/review207/deepseek-207-pg-final3.log`（最终复跑，含 PG 审计链与保留边界新断言；首次 `.cache/review207/deepseek-207-pg-final.log` 出现 1 项 transfer 清理超时，该用例单独运行与整轮复跑均通过，原始失败日志保留） |
| `node scripts/run-mysql-tests.js --embedded` | 31 项：30 通过、1 项 Windows 真实 POSIX SIGTERM 用例 skip、0 fail，exit 0；自有 embedded MySQL 停止并清理 | `.cache/review207/deepseek-207-mysql-final.log` |
| `npm run drill:deploy` | 3496ms，start/manage/stop/backup/upgrade-restart/restore（含审计链校验） | `.cache/review207/deepseek-207-deploy-drill.log` |
| `node scripts/check-policy-adr.js` | `OK config\approval-policy.yaml: version=1 adr=0031 ...`，exit 0 | `.cache/review207/deepseek-207-policy-adr.log` |
| `npx --no-install playwright test` | 27 passed（最终复跑 35.2s），exit 0 | `.cache/review207/deepseek-207-playwright-final2.log` |

## 三、未执行/环境限制（如实记录）

- 本机无容器引擎，Docker/Compose 镜像构建与容器化 OpenLDAP CI 未执行；`deploy/` 与 `.github/workflows` 的可执行配置与协议准备已完成，不上报为已验证。
- 飞书/企业微信真实应用凭据、真实回调域名、真实 LDAP/AD 目录与 TLS 属性、真实 SMTP/机器人收件人、容量/合规/试点、正式部署与渗透测试仍属企业/用户决策，未执行、未虚构。
- SQLite 官方 WAL 修复版本与运行边界见 `docs/issues/2026-10-06-productization-review-165-native-sqlite-runtime-audit.md` 与供应链报告；本批未更换宿主/全局 Node。

## 四、设计决定与理由

1. 人员静态 token 默认保留有界迁移窗口：存量部署以 `dpat_` 运行人员自动化，直接默认关闭会使所有既有部署立即失效。实现为默认窗口开放但每个 token 必须有界（人员 30 天、服务 365 天上限），并可通过 `serviceTokens.allowPersonTokens: false` 或 `personTokenDeadline` 关闭；关闭后只允许服务账号。
2. api-admin 为全局范围：见 ADR-0037，含明确契约（不获得密钥、审计链、任务内部等运维面）。
3. 审计保留边界存于 store-local `store_meta`：它是可重建的运维锚点，不进入可移植快照；外部可信 checkpoint 仍由 `dataapi audit checkpoint` 导出到独立位置，DB 内部 head 不构成外部证据（HTTP 响应中 `tailDeletionVerifiable` 如实为 false）。
4. mail 渠道需注入 SMTP transport：不新增全局依赖，未配置即启动失败，不静默丢弃。

## 五、附带修正

PostgreSQL 的 `auditEvents` 原先没有 `chain()`，`/manage/audit/verify` 在 PG 上会返回“审计链不可用”。本轮补上 PG 的 `chain/chainHead/getChainStart`，并在真实 PG 上断言保留边界后链仍可验证（`tests/integration/pg-store.test.js` 第 4 项）。


