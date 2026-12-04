# G0–G6 缺口收口批次（第 9 批）实现与自测证据

日期：2026-10-16。本文件记录本轮把「路线图声称完成、源码实际缺失」的条目真正补齐的过程：逐项的真实入口、真实命令与结果。
路线图逐条映射见 `docs/issues/2026-10-13-productization-execution-201-master-delivery.md`（本轮已同步**修正被高估的行**，不再把「模块已有」写成「已接入」）。

约定：`完成(自测)` = 有本轮真实命令与日志；`企业待定` = 需要真实目录/凭据/网络/合规或正式部署决策，未执行、未虚构。

## 一、逐项实现

| 缺口（路线图/评审项） | 改动与真实入口 | 证据 |
| --- | --- | --- |
| 服务端无 `server/discover`，官方现代客户端根本连不上（review-67 item1） | `src/server/mcp/index.js:171`：现代版本（`2026-07-28`）专用 `server/discover`，返回 `supportedVersions`/`capabilities.tools.listChanged`/`_meta` 服务器信息；非现代版本调用显式报错而不是假装支持。HTTP 层把探测与 `initialize` 一样视为建连请求：`src/server/http/index.js:1318`（`isDiscover`），首请求无 session 也放行 | `tests/server/mcp-sdk-interop.test.js`、`tests/server/mcp-python-sdk-interop.test.js` |
| 官方 TS 客户端未接入（review-67 item1） | `tools/mcp-client/package.json` 钉 `@modelcontextprotocol/client` **2.3.1**；无需回退的 `versionNegotiation: { mode: { pin: "2026-07-28" } }`——服务端没有 `server/discover` 时测试会直接失败，而不是悄悄退回 legacy | `tests/server/mcp-sdk-interop.test.js`（断言 installed 版本 == 钉住版本、协商到 modern、`capabilities.tools.listChanged === true`、list/call/**error**/订阅/关闭） |
| 官方 Python SDK 客户端缺失（review-67 item2） | 新增 `tools/mcp-python-client/`：`requirements.txt` 钉官方 `mcp==2.3.0`，`client.py` 以 `mode='auto'` 先探测 `server/discover` 再协商；未装环境时**报出引导命令而不是 skip**。原手写纯标准库客户端保留为**第三个**独立实现，未被替换 | `tests/server/mcp-python-sdk-interop.test.js`；`tests/clients/mcp_client.py` + `tests/server/mcp-python-client.test.js` |
| activation/rollback 不发 `tools/list_changed`（review-08 §2） | `src/server/http/index.js:861` `broadcastToolsChangedByApi(apiId, environment)`：按 API 找出全部 consumer 逐个广播，跨实例经既有 change channel；在 activation（`:2022`）与 rollback（`:2107`）成功后调用，binding 创建/撤销路径不变 | `tests/server/mcp-protocol.test.js:297`（现代订阅先收到 activation 通知，再收到 rollback 通知） |
| 无「断开后释放资源」断言（review-67 item3） | 现代订阅断开后服务端会话资源必须归零：`server.mcpTransportStats().subscriptions` 在有界等待内回到 0 | `tests/server/mcp-sdk-interop.test.js`（关闭订阅后轮询 `subscriptions === 0`） |
| `rate_limit_hits_total` 只声明不自增，限流告警永不触发（review-07 §1） | `src/server/execution/index.js:300` `recordRateLimitDecision`：限流判定处**两侧都记录**（`:386/:393` 共享限流器、`:395/:402` 单机限流器），`src/server/index.js:584` 把 `servingMetrics` 注入执行服务。只记拒绝会让「无流量」与「无限流」不可区分，拒绝**比例**告警需要分母 | `tests/server/metrics-serving.test.js`（真实 `/svc` 调用：配额内一次 + 被拒一次 → `rate_limit_hits_total{result="allowed"} 1` 与 `{result="limited"} 1`，HTTP 侧 429 与 `/metrics` 文本同时断言） |
| 缺 Helm 示例（Phase 5） | 新增 `deploy/helm/dataapi-studio`：`Chart.yaml`/`values.yaml`/`README.md` 与 `deployment`/`service`/`configmap`/`serviceaccount`/`pdb`/`servicemonitor` 模板。`runAsNonRoot` + `readOnlyRootFilesystem` + `capabilities.drop: ALL` + `seccompProfile: RuntimeDefault`，仅 `/tmp/dataapi` 可写；startup/readiness(`/readyz`)/liveness(`/healthz`) 三探针；`maxUnavailable: 0` 滚动升级；**配置里只写秘密名**，值只经 `secretKeyRef` 注入，chart 自身不渲染秘密 | `tests/deploy/helm-chart.test.js`（5） |
| 无可选 trace adapter 接口（review-07 §1、ADR-0035） | `src/server/operations/tracing.js`：适配器契约（`name`/`describe`/`startRequestSpan`/`shutdown`）、启动期严格校验、默认**真实 no-op**（`describe().exporting === false`，不谎称有 span 出进程）、只接收已交付形态（trace id 桶/route 桶/method/environment/status/outcome/duration，不含 SQL、参数、token、数据源/消费者/绑定 id）、单请求失败绝不影响请求。接线：`src/server/index.js:423`、HTTP 每请求 span `src/server/http/index.js:491`、只读入口 `GET /manage/system/tracing`（`tracing.read`） | `tests/server/tracing-adapter.test.js`（6） |
| 单机（memory/SQLite）下 `identity-sync`/`notification-dispatch` 永不运行、却报 `configured=true`（review-05） | `src/server/index.js:1258` `startJobScheduler()`（`:1773` 调用，**不再要求协调器**：单进程即单例），按各自 interval 真实运行已配置的任务。`datasource-health`（`:818`）与 `cluster-janitor`（`:824`）**仍然**与协调器绑定（其状态存于集群协调表），未配置即 `configured=false`——如实反映，不虚报 | `tests/server/scheduled-jobs-single-instance.test.js`（2） |
| 无手动同步入口（review-05 §3） | `POST /manage/system/jobs/:name/run`（`jobs.run`，`src/server/http/index.js:2732`）+ CLI `dataapi jobs run <name>`（`src/cli/dataapi.js:1195` 起）。未注册或未配置的任务一律拒绝，不报成「已运行」；`jobs.read` 为审计员只读，`jobs.run` 刻意不给审计员 | 任务运行与拒绝：`tests/server/scheduled-jobs-single-instance.test.js`；动作表见 `src/server/authorization/index.js` |
| OAuth 授权码可重放：`flow.claimCode` 实现完整却无调用者 | `src/server/auth/runtime.js:482`（`loginCode`）与 `:521`（`oauthComplete`）：在向 provider 换取身份**之前**先 `flow.claimCode({providerId, tenant, code})`，重放得到 `AUTH_LOGIN_CODE_REPLAYED`；provider 不会第二次看到同一个 code | **新增** `tests/server/auth-code-replay.test.js`（3）：同一 code 换新 state 仍被拒、被拒时 provider 调用次数不变（`seen` 数组）、另一个 code 仍可正常登录（对照）、state 被别的 clientBinding 消费即 `STATE_MISMATCH`、口令型 provider 无 code 流时明确拒绝 |
| 作者 token 无轮换、`ipAllowlist` 服务端支持但未暴露 | `src/server/identity/index.js:430` `rotateAuthorToken`：同事务签发新摘要并撤销旧 token，可带 `ipAllowlist`/`expiresAt`/`ttlDays` 并写审计；`POST /manage/tokens/:id/rotate`（`src/server/http/index.js:2344`）；签发/轮换均接受 `ipAllowlist`；CLI `dataapi tokens issue|rotate --ip-allowlist`（轮换保留原绑定，除非显式替换） | `tests/server/author-token-lifecycle.test.js`（3） |
| 无「本地/应急账号可整体关闭」（Phase 3 验收） | `src/server/config.js:229`/`:740` `localAccounts`（`enabled` 默认 true 兼容存量、`emergencyAdminOnly`、`emergencyAdminIds`，未知键/类型/非法 id 启动即失败）；判定在 `src/server/identity/index.js:133/138`（`localPersonCredentialRefusal`），用于签发（`:353`）、轮换（`:455`）、认证（`:556`）；`/manage/settings` 只读暴露 `localAccountPolicy`（`src/server/http/index.js:1020`） | `tests/server/local-accounts-policy.test.js`（3） |
| OpenAPI「示例」是占位符（review-08 §3） | `src/server/catalog/openapi.js:59` `validateHttpExample`（`:184` 写入 `x-dataapi-example-execution`）：逐项校验生成的 curl——URL 只允许 `$DAPI_BASE_URL` 占位、GET/HEAD 不得带 `-X`、方法必须与 operation 一致、凭证只能来自 `$DAPI_CONSUMER_TOKEN`、body 占位与 `requestBody` 必须一致、无 shell 元字符——据实给出 `{status:"validated"}` 或 `{status:"invalid", reason}`。**自证不算证据**：另有一条端到端用例把运行中部署发布的命令取回来、替换占位后用真实 bash+curl 执行，再从服务端应答里逐一读回 URL/方法/路径/查询/凭证 | `tests/server/openapi-example-execution.test.js`（4）；`docs/adr/0036-...md` 附录；`docs/ops/deployment.md` §10 |
| 服务端模式变更对比拿候选与自己比（review-08 §4） | `GET /manage/apis/:id` 增加 `baseReleases`（只含候选 `baseReleaseNo` 真正指到的 release，去重且有界）；`app.js:739` 服务端分支据此设 `compareBase`（含 `releaseNo`/`definitionHash`），`diffBaseLabel`（`app.js:1313`）无基线时明示「无对比基线：未取得上一版本」，而不是把「0 项变化」当成结论 | `tests/server/change-base-release.test.js`（3）；`tests/prd.spec.js` Test 18 |
| 无调用统计（Phase 6） | `GET /manage/invocations/summary?days=&apiId=&consumerId=&outcome=`（`src/server/http/index.js:2267`）：按 API/消费者/结果聚合真实记录，**明示自己覆盖了什么**——窗口（`window.days/since/until`）、读取条数、是否被行上限截断（`maxRows`/`truncated`）、被省略的组数（`omitted`）；可见范围与记录列表逐字一致（跨团队 API 直接 403，无自有 API 返回空窗口而不是报错）。工作台调用页新增统计面板（`app.js:1572`） | `tests/server/invocation-summary.test.js`（4）；`tests/prd.spec.js` Test 19 |
| 转移套件清理偶发 `closing the transfer resources failed` | 见下第三节：**已复现并定位到真实根因**，按根因修（未放宽任何断言、未跳过任何用例） | `.cache/review/final-pg.log`（失败，含新消息）、`.cache/review/fix-pg.log`（修复后） |

## 二、本批真实命令与结果

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| `npm run test:unit` | 867/867，0 fail/cancel/skip/todo，自然 exit 0 | `.cache/review/final-unit.log` |
| `npm run test:unit`（本轮新增 2 个测试文件后复跑） | **871/871**，0 fail/cancel/skip/todo，自然 exit 0 | `.cache/review/fix-unit.log` |
| `node scripts/run-pg-tests.js --embedded` | 首轮 382/383（复现清理 flake 并给出真实原因，见第三节）；修复后复跑见下方 | `.cache/review/final-pg.log`、`.cache/review/fix-pg.log` |
| `npx --no-install playwright test` | **31 passed**（41.3s），exit 0 | `.cache/review/final-playwright.log` |
| `node scripts/deploy-drill.js` | 2285ms，start/`/readyz`/manage/stop/backup/upgrade-restart/restore（含审计链校验），exit 0 | `.cache/review/final-drill.log` |
| `node scripts/supply-chain/run.js --audit-registry https://registry.npmjs.org/` | 报告已写，exit 0 | `.cache/review/final-supply.log`（报告路径见日志：`.cache/supply-chain/2026-10-16T05-32-57-541Z-5b8397`） |
| `node scripts/check-policy-adr.js` | `approval policy ADR check passed`，exit 0 | `.cache/review/final-policy-adr.log` |
| `grep -R "tests/\|DATAAPI_TEST_" src/` | 无匹配（G0 约束保持） | 本轮多次核对 |

## 三、清理 flake：复现、根因与修复（第 18 项）

**症状**：`tests/integration/pg-store-transfer.test.js:295`（真实备份/恢复/服务调用）在全量 embedded PG 跑时偶发 `failureType: 'testCodeFailure'`，失败信息只有 `AggregateError: closing the transfer resources failed`——**用例主体的断言全部通过**，只有收尾失败，且失败资源在报告里不可见。

**第一步：让失败自描述（这本身就是必需的修复）。**
Node 的测试报告器对 `AggregateError` 只打印聚合信息，`errors` 数组里的逐条原因不可见。`tests/store-transfer-integration/helpers.js` 的 `withLedger` 现在把逐条首行（去重）拼进聚合消息（`summarise`）；`transfer resources were kept` 分支同样把 notes 拼进消息。没有这一步，任何一次复现都无法定位——这正是此前只能看着它偶发的原因。

**第二步：复现。**
本批共跑了 4 次全量 embedded PG：前 3 次 383/383 通过（`.cache/review/pg-phaseF.log`、`xfer-repro-2.log`、`xfer-repro-3.log`），**第 4 次复现**（`.cache/review/final-pg.log`，382/383）。新消息直接给出了资源与原因：

```
closing the transfer resources failed:
  drop database dataapi_xfer_src_c0715bf2 failed:
  error: canceling statement due to statement timeout
```

**根因**：`DROP DATABASE ... WITH (FORCE)` 不是一条轻量管理语句——它要终止并回收该库的全部后端，再删除该库的文件。转移套件对**所有**管理语句共用同一个预算（`ADMIN_STATEMENT_TIMEOUT_MS = 15000`，`adminQuery` 客户端兜底 20000ms）。在满负载并行跑整套件时，源库的 DROP 在服务端真实执行超过 15 秒被 `statement_timeout` 取消；ledger 随后**正确地**拒绝把一个自己无法证明已删除的库当成已清理（这正是它的设计目的：宁可不删，也不谎报）。所以失败不是「预算不足被抢占」这种模糊说法，而是**用通用管理语句的预算去跑一条重语句**。

**修复**（`tests/store-transfer-integration/helpers.js`）：
- `createAdminPool(connection, max, options)` 支持按池指定 `statementTimeoutMs`；`adminQuery(pool, text, params, label, budgetMs)` 支持按语句指定客户端预算。
- DROP 专用池与预算：`ADMIN_DROP_STATEMENT_TIMEOUT_MS = 60000`、`ADMIN_DROP_BUDGET_MS = 75000`（客户端 deadline 留在服务端 abort 之外，所以真正卡死的 DROP 会报服务端的取消原因，而不是一个「客户端没看到结果」的哑超时）。
- **没有任何断言被放宽、没有任何用例被跳过**：DROP 仍然必须成功，其管理池的 `end()` 仍然必须被确认，否则库/模式保持 owned、目录不删、重试路径不变。

**验证**：`node scripts/run-pg-tests.js --embedded tests/store-transfer-integration/ledger-cleanup.test.js tests/integration/pg-store-transfer.test.js` 10/10（`.cache/review/fix-xfer-targeted.log`）；随后全量 embedded PG **383/383，exit 0**（`.cache/review/fix-pg.log`）。清理语义的既有私有套件（`ledger-cleanup.test.js` 5 项：确认过的 close 才解除删除阻塞、未确认的池保留目录、未预期的清理错误绝不放绿）在改动后全部通过。

**诚实边界**：这次复现是在本批第 4 次全量跑时出现的（约 1/4 的概率），所以「修复后一轮全绿」本身不构成统计证明。构成证据的是**机制**：失败是服务端真实执行超过 15 秒后被 `statement_timeout` 取消，而 DROP 现在拥有 60 秒语句预算（客户端 75 秒兜底）；其余管理语句预算一字未动。失败时的原始日志（含新消息）保留在 `.cache/review/final-pg.log`。

## 四、本批最终回归

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| 定向：`node scripts/run-pg-tests.js --embedded tests/store-transfer-integration/ledger-cleanup.test.js tests/integration/pg-store-transfer.test.js` | 10/10，exit 0 | `.cache/review/fix-xfer-targeted.log` |
| `npm run test:unit` | **871/871**，0 fail/cancel/skip/todo，自然 exit 0（较基线 867 新增 `auth-code-replay` 3 项、`metrics-serving` 限流指标 1 项） | `.cache/review/fix-unit.log` |
| `node scripts/run-pg-tests.js --embedded` | **383/383**，0 fail/cancel/skip/todo，257391ms，自然 exit 0，自有 embedded PG 已停止并清理临时数据（含 DROP 预算修复） | `.cache/review/fix-pg.log` |

## 五、未执行 / 环境限制（如实记录）

- 本机无容器引擎：Dockerfile/Compose **未在本机构建或运行**。~~Helm chart 未渲染~~——**2026-10-17 第 11 批已推翻**：`tools/helm/install.js` 装了钉住并校验 sha256 的 `helm v3.16.4`，`tests/deploy/helm-render.test.js` 真跑了 `helm lint`/`helm template` 并把渲染结果交给服务端自己的配置加载器（见 7.6）。仍未执行的是 `docker build`、`helm install/upgrade` 到真实集群。
- ~~**容器化 OpenLDAP 的真实 bind 未执行**~~——**2026-10-17 第 11 批已部分推翻**：套件在无环境变量时会自己起一个进程内 LDAPS 目录（`ldapjs-promise` 钉在 `tools/ldap-directory/`），bind/拒绝/搜索/组变更 3 个用例**已在本机真实通过**。但它不是 OpenLDAP（不经过其 schema/ACL/TLS 栈），所以 `verification.liveVerification` 仍为 `"pending"`，容器 job 的首次绿跑仍是过闸条件（见 7.4 的补记与 7.6）。
- 飞书/企业微信真实应用凭据与回调域名、真实 LDAP/AD 目录与 TLS 属性、真实 SMTP/机器人收件人、容量/合规/试点、正式部署与渗透测试仍属企业/用户决策，未执行、未虚构。
- 官方客户端互通测试依赖 `tools/mcp-client/node_modules` 与 `tools/mcp-python-client/.venv` 各自目录内的钉住安装；缺失时报出引导命令而不是跳过（`tests/server/mcp-sdk-interop.test.js`、`mcp-python-sdk-interop.test.js`）。

## 六、设计决定与理由

1. **`server/discover` 只对现代版本定义**：legacy 版本上返回该方法会让一个不存在的协商语义凭空存在；非现代版本显式报错，客户端据此走它自己的 legacy 路径。
2. **限流指标记录两侧**：`rate_limit_hits_total` 的用途是「限流器是否在正常工作」。只记拒绝，会让「这条 binding 从来没被限过」与「根本没流量」不可区分，拒绝**比例**告警需要分母——这也是告警示例能真正触发的前提。
3. **trace adapter 默认 no-op 且自述 exporting=false**：不新增依赖、不静默丢数据，也不让任何界面/文档声称 span 正在离开进程。
4. **DROP 单独预算**：见第三节。这是本批唯一一处「预算被调大」，且只针对一条可被证明为重的语句；其余管理语句预算一字未动。
5. **调用统计把「覆盖了什么」写进响应**：窗口、读取条数、截断、被省略的组数都是响应的一部分。一个悄悄漏掉记录的总数比没有总数更糟。
6. **变更对比宁可说「无基线」**：候选的 `baseReleaseNo` 为 0（草稿提案）时返回空，前端明示「无对比基线：未取得上一版本」，而不是拿自己与自己比得出「0 项变化」。

## 七、后续收口（2026-10-16 续）：部署演练证据 / 密钥来源 / 真实 OpenLDAP 闸门

第 9 批之后继续把「还没真正闭环」的四件事补到可复核的程度。逐项如下。

### 7.1 R207-10 部署演练：从「起停+备份恢复」补成真实发布链路

`scripts/deploy-drill.js` 现在用 `embedded-postgres` devDependency 起**真实 PostgreSQL**，并把一条真实发布链路走完：

| 步骤 | 真实做了什么 |
| --- | --- |
| `postgres` | 起真实 PG（本轮日志：16.14，127.0.0.1:60705），建 `drill_items` 并插入一行 |
| `publish` | 经管理 API 注册数据源 → 服务账号 → token → 提案 → 审批 → 激活到 `prod` → 消费者 → 凭据 → 绑定 |
| `invoke` | 用消费者凭据调 `/svc/<path>`，并**单独**再调显式 `/svc/prod/<path>`，两者都必须 200 且响应体里出现真实行 |
| `backup` | WAL 感知备份（主库 4096 字节 + 539560 字节 WAL，只复制主库文件会丢最近写入，这是之前实测发现的缺陷） |
| `upgrade-v1` | 把库降级到 `user_version=1` 后重启：真实 v1→v2 前向迁移，账号与 release 保留、**迁移期间仍在服务** |
| `future-schema-refusal` | 写 `user_version=99` 后启动必须 exit 1 并给出文档化原因（本轮实跑 826ms） |
| `restore` | 恢复到新目录，校验审计链，然后**再次调用**该 release（必须仍能取回同一行） |

一个真实缺陷也在这里修掉了：`restart` 曾拿「只 bootstrap 过的账号列表」与重启后比较，得出「账号集合变了」。现在 `durableAccounts` 在发布**之后**读取，重启用它比较（并把 `summary.accounts` 一起记录）。

### 7.2 CI：官方 Python MCP 客户端被真正安装

`tests/server/mcp-python-sdk-interop.test.js` 在 `tools/mcp-python-client/.venv` 缺失时是 `assert.fail` 而**不是 skip**。所以 `.github/workflows/ci.yml` 的 unit job 必须真的装它：新增 `actions/setup-python@v5`（3.12）+ 在 `tools/mcp-python-client/.venv` 里按 `requirements.txt` 钉住安装。这一步缺失时 job 会红，而不是「看起来绿的一个客户端都没有」。

### 7.3 主密钥来源接口（Phase 5「先定接口」）

`src/server/operations/master-key-source.js`（新）：

| 来源 | 真实行为 |
| --- | --- |
| `env`（默认） | 每个版本一个环境变量**名**；缺变量或变量为空都是失败，报文只点名变量、**绝不回显值** |
| `file` | 一份 JSON `{"<version>": "<material>"}`，绝对路径，**每次读取都重新读文件**，所以改写文件即可被下一次加载看到 |
| `external` | 远程扩展点：没有 `load` 就不允许存在；`describe()` 一律带上 `name` 与 `remote:true`；自身不提供 `loadSync` |

接线：`src/server/index.js:110` `createStoreCryptoProvider` 在没有 `options.masterKeyMaterial` 时走 `resolveMasterKeyMaterialSync(keyRing, {env, factories})`（`:118`），把 `keySource` 交给 `createKeyRingCrypto`（`:144`）；`options.masterKeyMaterial` + `options.masterKeySource` 是 KMS/Vault 的注入路径（异步取回、启动是同步的，所以由调用方先取好再交进来）。`describeKeys()` 三后端都新增 `source`（`store/index.js:799`、`sqlite.js:925`、`postgres.js:1336`），只报来源事实、不报材料。

配置：`secrets.keyRing` 新增 `source`/`file`；`keys` 与 `file` 混写、`file` 非绝对路径、来源名非法一律启动失败；`source: external` 报「本构建不发布的扩展点」而不是当成拼错。ADR-0034 补第 8/9/10 条决策，`deploy/studio-server.example.yaml` 与 Helm README 记录两种形状与「为何不能混写」。

证据：`tests/server/master-key-source.test.js`（9）——两个内置来源的失败路径、重读文件、远程来源契约、按配置选源、只读取**被配置的版本**、配置拒绝混写、参考配置的两种形状正是解析器接受的形状、file 来源的 store 真实用 `v2` 加密并报出 `source`、注入的 KMS 材料就是 store 用的材料且状态显示 `remote:true`。

### 7.4 容器化 OpenLDAP 真实 bind 闸门（Phase 3 验收）

路线图 Phase 3 的验收原话是「对容器化 OpenLDAP（CI）做真实 bind 测试：成功/错误密码/用户不存在/组变更后角色变化/LDAP 注入字符串被转义」。本轮把它落成三个文件 + 一个 CI job：

| 文件 | 作用 |
| --- | --- |
| `tests/fixtures/ldap/openldap-directory.js` | 目录*内容*与 provider 配置的唯一来源（用户/组/注入清单/角色规则/DN 形状/所需环境变量名）。放在夹具里，是为了让「不需要目录的那一半」可被真实执行 |
| `tests/ldap/openldap-real-bind.test.js` | 真实 bind 套件：**自己用 LDAP 建目录**（管理员 bind 写入 OU/用户/组），再做上表五个断言，外加空口令与「同步路径也要看到组变更」。缺环境时 `assert.fail` 并打印引导；3 个用例、0 skip |
| `tests/server/ldap-openldap-fixture.test.js`（5） | 不需要目录的那一半，**现在真实执行**：配置被 `createIdentityProvider` 接受、身份属性≠用户名且每个条目都有、注入清单仍含能区分「转义了」与「没转义」的值（`*`、`alice*` + 同名前缀的第二个 uid、结尾反斜杠）、复位被限制在测试自己的条目内（**碰不到管理员**）、角色规则覆盖夹具自己的每个组且角色合法 |
| `.github/workflows/ci.yml` 的 `openldap` job | 用仓库既有测试证书（`CN=localhost`、SAN `DNS:localhost`，不新增密钥材料、任何地方都**没有**关闭校验）起 `osixia/openldap:1.5.0`；`openssl s_client -verify_hostname -verify_return_error` 做 TLS 就绪探测；再 `node --test tests/ldap/openldap-real-bind.test.js`；失败时打印容器日志，最后只删自己的容器 |

两个「让声明可被检查」的守卫：`tests/deploy/workflow-syntax.test.js`（3）解析 `ci.yml` 并（a）要求每个 step 恰为 `uses`/`run` 之一、(b) 每个 `run` 块过 `bash -n`（GitHub 在 Linux 上就是 `bash -e`）、(c) `openldap` job 仍按名调用该套件、仍起容器、仍清理、且设齐套件自己声明的 5 个变量；`tests/test-runner-selection/selection.test.js` 断言两个数据库 runner 都**不**选这个套件（否则「本机没有目录」会变成一条红的数据库用例）。

**诚实边界（本节最重要的一句）**：本机无容器引擎，**这个 job 与套件里需要目录的那一半都没有执行过**。已执行的只有：不需要目录的那一半（5 项）、套件在没有环境变量时 exit 1 / 3 fail / 0 skip、以及工作流本身可解析且 `run` 块语法正确。「首次绿跑」仍是过闸条件——套件与 `src/server/auth/providers/ldap.js` 里 `verification.liveVerification: "pending"` 都写着这句话。

> **2026-10-17 补记（第 11 批，已部分推翻上一段的「未执行」）**：上面说的是「本机没有目录」，现在套件在无环境变量时会**自己起一个进程内 LDAPS 目录**（`tests/fixtures/ldap/in-process-directory.js`，`ldapjs-promise@4.0.0` 钉在 `tools/ldap-directory/`），因此 bind/拒绝/搜索/组变更这 3 个用例**已在本机真实通过**（`mode: in-process`）。这**不是** OpenLDAP：它不经过 OpenLDAP 的 schema、ACL 与 TLS 栈，所以 `verification.liveVerification` 仍为 `"pending"`，容器 job 仍是过闸条件。外部模式（设齐 5 个变量）在无容器时仍 exit 1 / 3 fail / 0 skip；只设一部分则报 `the LDAP environment is incomplete` 并失败，不回退。详见 `2026-10-13-productization-execution-201-master-delivery.md` 第 11 批。

### 7.5 本批回归（2026-10-16 续）

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| `npm run test:unit` | **888/888**，0 fail/cancel/skip/todo，自然 exit 0（49.1s） | `.cache/review/ldap-batch-unit.log` |
| `node scripts/run-pg-tests.js --embedded` | **383/383**，0 fail，279547ms，自然 exit 0（含本轮新增的 `selection.test.js` 断言） | `.cache/review/ldap-batch-pg.log` |
| `npx --no-install playwright test` | **31 passed**（40.0s），exit 0 | `.cache/review/ldap-batch-playwright.log` |
| `node scripts/deploy-drill.js` | 12 步全绿，18798ms，exit 0 | `.cache/review/ldap-batch-drill.log` |
| `node scripts/supply-chain/run.js --audit-registry https://registry.npmjs.org/` | 报告已写，exit 0 | `.cache/review/ldap-batch-supply.log` |
| `node scripts/check-policy-adr.js` | `approval policy ADR check passed`，exit 0 | `.cache/review/ldap-batch-policy-adr.log` |
| `node --test tests/ldap/openldap-real-bind.test.js`（无 `DATAAPI_TEST_LDAP_*`） | exit 1，3 fail / 0 skip | `.cache/review/ldap-nodir.log` |
| `rg -n 'tests/\|DATAAPI_TEST_' src` | 无匹配 | — |

第 5 节「未执行 / 环境限制」在本批后新增一条：**OpenLDAP 真实 bind（containerized）与镜像构建仍未执行**，本轮交付的是它的可执行配置、套件与守卫；其余条目不变。

### 7.6 镜像与 Helm 校验：从「按文本读」补成「真跑真渲染」（2026-10-17，第 11 批）

第 10 批把 `deploy/Dockerfile` 与 Helm chart 留在「已写、未验证」的状态。本轮用通用实现补齐，**不引入任何项目运行时依赖**——两个工具都装在自己的目录里，`npm ci` 隔离安装，supply-chain 独立扫描与审计。

| 新增 | 真实做了什么 |
| --- | --- |
| `tools/helm/install.js` | 按平台从 `get.helm.sh` 下载 `helm v3.16.4`，**先比对发布方 sha256**（六个平台的摘要钉在文件里），再解压到 `tools/helm/bin`（git-ignored）。不碰全局环境、不依赖 PATH、不写项目依赖 |
| `tests/deploy/helm-render.test.js`（9） | 真跑 `helm lint` 与 `helm template`；把渲染出的 ConfigMap 里的 `studio-server.yaml` 喂给服务端**自己的** `normalizeServerConfig`；核对容器端口 = Service 端口 = 配置里的 `listen.port`、三个探针都按名指向 `http` 且路径是 `/readyz`/`/healthz`、`command`/`args` 与镜像 `ENTRYPOINT` 一致、配置卷的 ConfigMap 键正是命令读的那个文件、没有 Secret 模板且两个必需变量都来自 `secretKeyRef`、安全上下文（非 root/只读根/丢弃全部 capability）、以及两条 `fail` 护栏（sqlite+多副本、应急账号不含 bootstrap 管理员）**真的让渲染失败** |
| `tools/dockerfile/` + `tests/deploy/dockerfile.test.js`（6） | 用 `dockerfile-ast@0.7.1` 解析真实 Dockerfile：基础镜像固定、依赖层先于源码层且 `--omit=dev --ignore-scripts`、单一非 root `USER` 在最后一个 `RUN` 之后、`EXPOSE 4174`、`VOLUME ["/data"]`、`ENTRYPOINT` 的 `server start` 确由 `src/cli/dataapi.js` 分派、`HEALTHCHECK` 的 flags 与探针端口；另查 Compose 的 `read_only`、`no-new-privileges`、只读配置挂载、占位符口令、`service_healthy` 依赖与端口一致 |
| `tests/deploy/tool-provenance.test.js`（3） | 每个 `tools/*` 必须有 manifest + lockfile + 隔离安装脚本，依赖是**精确版本**且与 lock 一致；下载类工具每个平台都有 sha256；`ldapjs-promise`/`dockerfile-ast` **不在**项目依赖里 |

**这一步查出一个真实缺陷**：`deploy/Dockerfile` 的 `HEALTHCHECK` 探的是 `process.env.DATAAPI_PORT`，但服务端只读配置里的 `listen.port`（或 `--port`），**代码里没有任何地方读 `DATAAPI_PORT`**。也就是说健康检查会一直探默认端口，若配置改了端口就永远不健康、且看不出原因。已改为字面 `4174`，并由测试同时断言「配置里的端口是 4174」和「探针里不许出现 `DATAAPI_PORT`」。

同批还补了 `tools/mcp-client/install.js`（`npm ci` 而不是 `npm install`：后者可能改写 lock，使「被审计的版本」与「被运行的版本」不再一致），CI 的 unit 与 container 两个 job 都改为调用这些安装脚本，并在 `docker build` 之前先跑这两个不需要 daemon 的套件。

**诚实边界**：`docker build`、`helm install/upgrade` 到真实集群仍未执行（本机无 Docker daemon、无集群）。Helm 二进制的校验只到**发布方 sha256**（HTTPS 下载），**未做 GPG 签名校验**——本机取不到 `raw.githubusercontent.com` 的 `.asc` 且 gpg 无密钥；这一点写在 `tools/helm/install.js` 的文件头里，不声称「已验证发布」。
