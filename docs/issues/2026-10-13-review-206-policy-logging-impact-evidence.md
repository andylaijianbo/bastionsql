# review-206：版本化审批策略接入、结构化日志接入与影响分析导出（批次证据）

日期：2026-10-13。实施者：DeepSeek V4.1 Flash（唯一实施者）。本文件记录本轮
（review-206）实际完成、实际运行过的证据，以及仍受外部条件限制的部分。所有
数值均来自本仓库本次运行的原始日志，日志未被覆写。

## 1. 版本化审批策略文件真正接入运行服务（review-06 §2）

此前 `src/server/governance/` 是独立模块（含 `policy.js`/`rules.js`/`approval.js`/
`impact.js` 与单测），但**未接入运行中的服务**。本轮完成正式接入：

### 1.1 配置项与启动校验

- `src/server/config.js`：新增顶层 `governance` 段，键 `approvalPolicyFile`（字符串
  路径或 null）。未知键、非对象、非字符串都在解析期拒绝；默认 `null`。
- `src/server/index.js`：在创建任何 store/listener 之前用
  `loadPolicy(governance.approvalPolicyFile)` 载入；文件缺失、内容非法、规则越界
  都在启动即失败（fail-fast），而不是延迟到首次发布。
- 硬性安全规则不可被策略文件关闭或放宽：`policy.js` 在载入期拒绝把内建
  `Block` 规则降级、拒绝更改内建审批角色（证据见 §4 的 loader 用例）。

### 1.2 服务端只读暴露 policy hash/version/source

- `GET /manage/settings` 新增只读 `approvalPolicy: { version, hash, source,
  ruleCount }`（`src/server/http/index.js`），调用方为 platform-admin /
  api-admin / auditor。**只返回摘要，不返回规则列表**（用例断言 `rules` 为
  `undefined`）。

### 1.3 审批真正按策略文件执行

- `src/server/publication/index.js` 改用统一的 `evaluatePolicy(...)` 计算候选风险
  （内建规则 + 当前策略文件），候选记录 `risk.policyHash`。
- `approve`/`activate` 以策略评估得到的 `requiredApprovals` 为准：
  - `requiredCount > 1` 需要**不同审批人**满足（按 reviewer 去重计数，同一人重复
    审批不算）；
  - 审批记录绑定当时的 `policyHash`；策略在提案后变化时，旧审批不再计入（stale）。
- 默认（未配置策略文件）时行为与既有内建规则一致，保证回归安全；差异只在配置了
  策略文件、或规则要求多人/策略 hash 变化时出现。

## 2. 变更影响分析导出到服务与工作台（review-06 §3）

- `src/server/publication/index.js` 新增 `impact({ candidateId, actor })`：从真实
  Store 读取 active release、bindings、consumers，调用 `analyzeImpact` 计算字段
  新增/删除、路由/数据源/limits 变化、受影响绑定与消费者；按拥有团队做资源范围
  校验（非本团队且非 admin 拒绝；平台管理员可读）。无绑定返回真实的 0，不报错。
- `GET /manage/candidates/:cid/impact`（`src/server/http/index.js`）导出该结果。
- 工作台（`app.js`）评审页新增「影响分析」面板；**空/读取失败/已加载**三态分开：
  读取失败显示失败提示（含 401/403/HTTP 状态），绝不显示成「无影响」。

## 3. 结构化 JSON 日志接入运行时（review-07）

此前 `src/server/operations/logging.js`（受控字段集、脱敏、traceId）只有单测，未
接入服务。本轮接入：

- `src/server/index.js` 创建 `createStructuredLogger({ service: "studio-server",
  sink, allowFields })`；默认 sink 写 stdout，每行一个 JSON；调用方可注入
  `options.logSink`（测试或外部采集）。
- `src/server/http/index.js` 的请求 handler：每个请求生成/沿用 `x-request-id`
  （合法的客户端值被回显到响应头，否则生成新的），在 `finally` 中写入一条
  `code: "http.request"`、`phase: "http"` 的记录，字段限定为
  code/phase/route/method/status/durationMs/traceId/outcome/environment。
- `src/server/index.js` 在 `listen` 成功回调写入 `code: "server.listen"`、
  `phase: "startup"` 记录。
- 记录中不含自由文本 `message`/`sql`/`params`；受控日志器拒绝规范外字段，调用点
  用 try/catch 包裹，日志失败绝不影响请求或启动。

## 4. 威胁模型文档（review-07）

- 新增 `docs/security/threat-model.md`：列实际资产、信任边界、滥用用例与仓库内
  已实现对策（SQL 注入、跨环境提升、审批绕过、策略放宽、凭据、审计篡改、密钥、
  会话/CSRF、通知 SSRF、日志脱敏、MCP 会话、团队隔离、DoS 边界），并明确真实
  penetration test 需企业环境、未宣称已通过。与 `docs/security/supply-chain-threat-model.md`
  互补。

## 5. 本轮新增/更新的测试与命令

新增测试文件：

- `tests/server/governance-policy-integration.test.js`（6）：配置校验、策略文件不能
  削弱硬规则（loader）、requiredCount=2 需两名不同审批人、策略变化使旧审批 stale、
  非法策略文件启动失败、settings 只读暴露 version/hash/source。
- `tests/server/structured-logging-runtime.test.js`（2）：请求产生 traceId 关联的
  结构化记录且回显 `x-request-id`；非法 `x-request-id` 被替换。
- `tests/server/governance-impact-integration.test.js`（2）：真实字段 diff、团队隔离。
- `tests/prd.spec.js`：评审页断言「影响分析」面板可见（Playwright）。

本轮实际运行与结果：

| 命令 | 结果 | 原始日志 |
| --- | --- | --- |
| `node --test tests/kernel/** tests/cli/** tests/server/**`（接入策略前基线） | 807/807，0 fail | `.cache/review/policy-unit1.log` |
| 同上（接入策略 + 结构化日志后） | 815/815，0 fail | `.cache/review/policy-unit2.log` |
| 同上（加影响分析用例后） | 817/817，0 fail/cancel/skip | `.cache/review/policy-unit3.log` |
| `node scripts/run-pg-tests.js` | 383/383，0 fail，278214ms，自然 exit 0，自有 embedded PG 停止并清理临时目录 | `.cache/review/policy-pg.log` |
| `npx playwright test` | 27 passed | `.cache/review/policy-playwright.log`、`.cache/review/policy-playwright2.log`（含评审页影响面板断言后的全量复跑） |
| `npx playwright test -g "reviewer 只见本团队待审项"` | 1 passed（含影响面板断言） | `.cache/review/policy-playwright-impact.log` |

## 6. 与既有批次的关系

本轮不重跑、不改写第 1–6 批的原始日志（`.cache/review/deepseek-*`、`final2-*`、
`supply-chain-*` 等）。批次 6（环境维度、飞书/企业微信通知渠道、MCP SDK 标准客户端
互通、内嵌真实 MySQL 验收、原生 SQLite 版本入供应链报告、容器 CI job）的合并证据见
`docs/issues/2026-10-13-review-205-environment-and-interop-evidence.md`。

## 7. 仍受外部条件限制（非本轮可完成）

- 真实企业身份目录（LDAP/AD 具体属性与组、飞书/企业微信网络与回调、真实凭据）、
  审批升级规则与真实接收方、容量/合规/试点取舍：需用户/企业决策，集中列于总清单。
- 容器实际构建：本机无容器引擎；Dockerfile/Compose 与 CI job 已就绪，实际构建在 CI。

## 8. 纪律

未提交/未 push/未部署、未全局安装、未对外发送真实通知；未操作未知进程或资源；
未删除或覆写既有失败日志；测试仅操作自身创建的内存/临时资源。
