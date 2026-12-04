# Review198/199/191 批次交付（第一批）

日期 2026-10-13。实施者 DeepSeek V4.1 Flash（唯一），依 review200 批量模式交付。本文件是**批次进度与交付清单**，不是整个 G0–G6 Goal 的完成声明；G2 尚未整阶段验收，G3–G6 仍在进行。

## 1. 本批已完成并自测通过

| 包 | 内容 | 详细证据 |
| --- | --- | --- |
| review198 | 任务事务（保留清理）超时/取消时由数据库真实停止卡住的自有 SQL；共享同一单调总预算；不提交；普通 Store 预算不被污染 | [198 证据](2026-10-13-review-198-task-transaction-cancellation-evidence.md) |
| review199 | 健康写入同源修复：去掉 session 级预算污染、每条语句事务局部武装轮次剩余、失败路径不再把 ROLLBACK 排在阻塞语句后 | [199 证据](2026-10-13-review-199-health-write-cancellation-evidence.md) |
| review191 | G2 真实性能基线脚本 + 三个必需实跑 + 原始 JSON + 可复算 | [191 证据](2026-10-13-review-191-cluster-load-evidence.md)、[基线报告](../../perf/2026-10-13-local-baseline.md) |

## 2. 源码差异与哈希（相对 `.cache/review/root-198-before.json`，262 项）

| 文件 | before | after |
| --- | --- | --- |
| src/server/store/postgres.js | 7CB37A32AF8DA1EF615ED7DFFF164669F42AA855B8AF720722F555741535FF41 | 1C0243E4D9C324B6384A9D4FBD3541D96795624A00CC97EA928135A10FE00BF3 |
| src/server/cluster/health.js | 83399B7E2D57B9DB1B6504A09DD39D9DA5CD20D65CA774271FC5A23A0DB72DBC | 5821A37A8D102CEE5C9A0F57C412F62B1CE51B0FC011919A15C86BB9BD80F506 |
| src/server/datasource/index.js | 0640CFFAA7434FB6C04E59C2A9E1CBDB7561F32667078330DEBF9600D62ADD6D | 4C3910FB9763662832011DC4AFD525FC77FD675EC37F78F6198D5A3E67B160BC |

新增：`tests/integration/pg-task-cancellation.test.js`、`scripts/perf/cluster-load.js`、`tests/perf/cluster-load.test.js`。无删除（`.cache/review/deepseek-batch-file-delta.log`）。

## 3. 本批实际测试（全部自然退出、无删除断言/跳过）

| 套件 | 结果 | 时长 | 日志 |
| --- | --- | --- | --- |
| 新任务取消/健康写入测试（真实 PG） | 10/10，0 fail/cancel/skip/todo | 14773.3644ms | .cache/review/deepseek-198-task-cancellation-final1.log |
| 同测试文件改前对照（负向控制） | 3 pass / 6 fail（正是缺陷现象） | 44678.6103ms | .cache/review/deepseek-198-negative-control.log |
| 197 已验收套件回归 | 25/25，0 fail/cancel/skip/todo | 25833.9474ms | .cache/review/deepseek-198-accepted-25-after-fix.log |
| 原 job/Store 定向（4 文件） | 47/47 | 42179.9279ms | .cache/review/deepseek-198-store-targeted.log |
| 数据源安全（改后） | 8/8 | 4030.7675ms | .cache/review/deepseek-191-datasource-after.log |
| 性能脚本单测 | 6/6 | 2377.0823ms | .cache/review/deepseek-191-tests.log |
| 性能基线三轮 + 重复轮 | 全部 `PERF_RUN_COMPLETE`，exit 0 | 17–31s/轮 | .cache/review/deepseek-191-*.log |
| 全 unit（kernel/cli/server）一次 | 756/756，81 suites，0 fail/cancel/skip/todo | 36279.531ms | .cache/review/deepseek-g3g6-unit-baseline.log |

## 4. 本批未完成（继续实施的下一步）

- **G3 身份接入**：`src/server/auth/login-flow`（OAuth state + CLI 设备确认）与 `auth/session` 目前只有独立 foundation + 测试，**未接入** CLI 与 HTTP。已核实：`src/cli/dataapi.js` 没有任何 `login/logout/whoami` 命令；`src/server/http/index.js` 只有 `/manage/whoami`，没有登录/登出/续期/设备码端点。要达到 review-05 §2（Web 会话、CSRF/Origin、CLI 一次性流程、跨实例吊销一致）仍是主要工作量。
- **G3 提供方**：LDAP/飞书/企业微信的真实协议测试、离职同步 job 的实际接入与真实目录验收。
- **G4 治理/多环境**：环境一等公民、版本化审批策略文件、影响分析、consumer 凭据轮换/到期、通知 outbox。
- **G5 运维**：`/metrics` 认证边界与告警示例、审计链 CLI（verify/export/checkpoint）、密钥轮换演练、Dockerfile/Compose/Helm 与部署手册、供应链报告。
- **G6 协议与工作台**：MCP 版本矩阵与两种真实客户端、OpenAPI 校验与字段过滤示例、工作台按会话登录与全角色 Playwright。
- **G2 收尾**：主代理对 198/199/191 的独立复核，随后稳定源完整回归与 G2 阶段验收。

以上均**只列已核实的部分**；其余领域尚未逐项审计，不在此断言已完成或缺失。

## 5. 需要用户/企业决策（累计，最后统一处理）

1. 飞书/企业微信的网络与回调条件（内网出口、回调可达性），决定其是否列为必选。
2. LDAP/AD 细节：AD 还是 OpenLDAP、用户名属性、组是否嵌套、是否强制 LDAPS。
3. 规模预期与容量目标（团队/API 数、峰值 QPS、业务库类型数量）。
4. 合规要求（审计保留年限、是否导出 SIEM、等保/内控）。
5. 首批真实试点团队与业务场景。
6. 任务事务默认预算（`cluster.jobDeadlineMs`）与业务 SLA 的关系；是否需要更强的中途取消能力。

## 6. 安全与纪律

- 未提交、未 push、未部署、未安装全局环境；只操作本机隔离 schema/临时目录/自有 embedded PG。
- 未操作未知进程或未知资源；本轮自己残留的两个 embedded PG 临时目录已确认无 postgres 进程，递归删除被本机策略拒绝，按原样保留未绕过。
