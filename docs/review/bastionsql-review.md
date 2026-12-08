---
template: sheet
theme: blueprint
title: BastionSQL 深度评审
subtitle: 架构 · 功能 · UI · 工程治理 · 建议
cols: 3
lang: zh
source: 2026-12-08 · main @ cf61b31
---

Lead: 结论先行——**设计完成度远高于可交付完成度**。CapabilityIR 单源、控制/数据双平面、真 AST 防火墙、三态写幂等、单二进制交付都落到了代码，本地 39 MB 二进制实测跑通。但 Go 版是 2026-12-06 起三天内重写的。仓库里仍并排躺着 5 万行 Node 原型和 6.4 万行 Node 测试。写审批单只有校验没有签发，部署默认值也不安全。

## A 总评 {span=2}

| 维度 | 判断 | 关键依据 |
|---|---|---|
| 架构设计 | 8.5 / 10 | CapabilityIR 同时驱动 HTTP、OpenAPI 3.1、MCP 与验收；双平面在路由层物理隔离 |
| 功能覆盖 | 7.5 / 10 | v1.0 发布生命周期完整；LDAP/飞书/企微、python-transform 明确推迟到 v1.1 |
| UI 完成度 | 8.0 / 10 | 完整设计 token、深色优先、CodeMirror 6、双语、命令面板 |
| 工程质量 | 6.0 / 10 | Go 仅 66 个测试函数 / 5.5k 行；CI 不跑 PG、MySQL 与浏览器 E2E |
| 生产就绪 | 5.5 / 10 | 指标、追踪、审计齐全；但写审批单缺签发入口、无入站 TLS、部署默认值不安全 |

## B 架构全景 {span=2}

```flow
(Workbench · CLI) -> 控制面
(Agent · App) -> 数据面
控制面 -> 治理服务
数据面 -> 执行内核
执行内核 -> 运行护栏
运行护栏 -> (业务数据源)
治理服务 -> (元数据 Store)
(元数据 Store) -> 执行内核: LISTEN/NOTIFY
```

| 包 | 职责 | 评价 |
|---|---|---|
| internal/app | 组合根：装配 Store、Engine、Governance、四类 Surface | 依赖方向干净，无循环 |
| internal/contract | CapabilityIR、OpenAPI 3.1 生成与校验 | 真正的差异化核心 |
| internal/kernel | sqlast、参数校验、哈希、快照 bundle | 解析器选型正确 |
| internal/engine | 目录、缓存、执行器、护栏、限流 | 控制面与数据面共用 |
| internal/governance | 编辑锁、SoD、R1–R6 风险、策略、验收 | 规则可配置、可审计 |
| internal/store | SQLite/PG、密钥环、审计链、幂等账本 | 接口偏大，见风险 |

## C 五个真正的亮点

- **CapabilityIR 单一真值源**：一份定义同时编译出 `/svc/*` 路由、OpenAPI 3.1、MCP 工具与双通道验收，避免"文档、接口、工具"三套漂移。
- **双平面物理隔离**：`--role=control|data` 在路由层不挂载对方面；`bsql_a_*` 与 `bsql_c_*` 前缀互斥，控制面拒绝消费凭据、数据面拒绝编排凭据。
- **真解析器而非正则**：PostgreSQL 走 `go-pgquery` WASM，MySQL 走 TiDB parser；拦截多语句、`FOR UPDATE`、`SELECT INTO`、写 CTE、`pg_sleep`。
- **三态写幂等租约**：`IN_FLIGHT → COMPLETED / UNCERTAIN`，崩溃窗口 fail-closed，跨库场景保证业务表至多改一次。
- **交付形态克制**：零 CGO 单二进制、内嵌 UI/迁移/策略、Distroless 镜像，CI 硬卡 48 MB 体积。

## D 架构与实现风险

- **写审批缺签发入口（本地已修复）**：修复前 `X-Approval-Ticket` 有校验、有消费，但 `CreateWriteTicket` 全仓库无调用方，控制面也没有审批单路由或 CLI。现补 `GET/POST /api/v1/write-tickets` 与 `ticket request|ls|approve|revoke`，执行前强制校验审批人。
- **默认部署不安全**：`deploy/docker-compose.yml` 给 PG 口令和参数哈希键留了 `change_me` 默认值，连接串 `sslmode=disable`，端口直接映射宿主机；`internal/cli/server.go` 只有 `srv.Serve(ln)`，没有入站 TLS。
- **控制面读接口只认证不鉴权**：`/api/v1/apis`、`/apis/{id}`、`/datasources`、`/roles`、`/policy` 直接挂 handler，viewer 也能读到 SQL 模板与数据源元数据；只有审计、调用记录、账号等少数列表加了权限门。
- **不确定写判定靠子串**：`isUncertainWriteError` 兜底用 `strings.Contains(err, "commit")`；驱动一改错误文案，就可能把确定失败记成 `UNCERTAIN`，或把提交超时当普通失败。
- **进程内状态与多副本语义**：目录、响应缓存、环路熔断默认在节点内存；只有限流和幂等有 PG 共享模式。扩容前要逐项标注"节点本地 / 集群一致"。
- **Store 是 75 方法的上帝接口**：任何新模块都依赖整张表；建议按 API、消费方、审计、治理拆成窄接口，测试替身才可控。
- **自研密码学缺外部锚点**：HMAC 审计链只能证明"链内自洽"，持有密钥者可整链重写；ADR-0033 的外部 checkpoint 在 Go 版尚未实现。
- **调用记录无保留策略**：`invocations` 只增不删，长期运行会拖垮元数据库；需要按天/按月分区或 TTL 归档。
- **文档与代码漂移**：`docs/architecture.md` 写到第 2 节就截断；SECURITY.md 的 6 个工具名与代码不一致；`security-admin` 角色在代码里并不存在。

## E 功能地图

| 能力 | 状态 | 说明 |
|---|---|---|
| API 全生命周期（草稿→候选→审批→发布→回滚） | ok 已交付 | 编辑锁、非自审、不可变 Release |
| 双 MCP（消费面 / 编排面 6 工具） | ok 已交付 | 渐进发现 + Resources |
| 字段权限、OBO 行级、Keyset、限流 | ok 已交付 | 有演示数据与门禁测试 |
| 写审批单 + 三态幂等 | warn 半成品 | 三态幂等实测通过；审批单只能校验/消费，没有签发入口 |
| OpenAPI 3.1 / 快照导入导出 / 审计 / 密钥轮换 | ok 已交付 | CLI 全覆盖 |
| 分面部署 + PG LISTEN/NOTIFY | ok 已交付 | 有真实 PG 集成测试（CI 未跑） |
| LDAP / 飞书 / 企业微信 | warn v1.1 | 国内企业落地的第一道门 |
| python-transform 沙箱 | warn v1.1 | 数据团队的高频诉求 |
| CEL 行策略、Redis 限流、KMS/Vault | no 规划中 | ADR-0041 已列 |
| 调用记录保留 / 审计 checkpoint | no 缺口 | 生产必补 |
| 端到端压测 / 前端测试 | no 缺口 | 现有数字均为微基准 |

## F UI 与设计系统

| Token | 值 | 用途 |
|---|---|---|
| `--bg-canvas` | `#09090b` | 画布，深色优先 |
| `--bg-surface` | `#111318` | 卡片与面板 |
| `--border-subtle` | `#1f222b` | 分隔线，层级主要靠边框 |
| `--text-primary / secondary / muted` | `#f4f4f5 / #a1a1aa / #71717a` | 三级文本 |
| `--accent / success / warning / danger` | `#3b82f6 / #34d399 / #fbbf24 / #fb7185` | 语义色，成对 soft/border |
| 字体 | Inter + PingFang SC / 微软雅黑 | 中英混排 |
| 圆角 / 间距 | `rounded-md/xl` · 4px 基数 | 卡片、徽章、表格一致 |

优点：三段式侧栏（工作区 / 基础设施 / 安全审计）信息架构清楚；`Cmd/Ctrl+K` 命令面板、hash 路由 + `React.lazy`、`i18next` 双语、CodeMirror 6、表格 `tabular-nums`、深浅双主题都到位。截图里的层级、留白、状态徽章是成熟后台产品的水平。

## G UI 与前端问题

- **StudioView 1464 行、20+ 个 useState**：改一个字段牵动整页，建议拆成 `useDraft`、`useDebugRun` 与字段/参数/编排三个子面板。
- **后端英文文案直出**：中文界面里出现 `Field "tier" removed from contract`、`SQL template modified`；应返回结构化 reason code，由前端翻译。
- **状态词未本地化**：`PROPOSED / ACTIVATED / PASS / FAIL` 在中文模式下仍是英文。
- **零前端测试**：`web/` 没有单测；`tests/e2e-go/workbench.spec.mjs` 存在但未接入 CI。
- **弱文本对比度**：`#71717a` 在 `#111318` 上约 4.0:1，长时间盯盘偏累；关键元数据建议提到 `--text-secondary`。
- **识别度偏通用**：卡片 + 徽章 + 蓝紫语义色，像通用 AI 仪表盘；安全产品可强化"堡垒"视觉母题（盾/锁/风险色带），并把端点、SQL 统一等宽字体。
- **旧 UI 未清**：根目录 `index.html + app.js(217 KB) + styles.css(36 KB)` 仍是浅色 DataAPI Studio，与新 React 版并存。

## H 仓库与工程治理

| 项 | 现状 | 建议 |
|---|---|---|
| 双实现 | Node `src/` 49.7k 行 + `tests/` 64.3k 行；Go 18.1k 行 + 5.5k 行测试 | 打 `baseline-node-freeze` tag，移到 `legacy/` 或独立分支 |
| 入口 | 根 `package.json` 的 `main` 仍指向 `app.js` | 根包只保留 workspace 与脚本，明确 Go 是唯一产品 |
| CI | 只跑 Go 单测 + React 构建 | 补 PG 16 / MySQL 容器、E2E、覆盖率门槛 |
| 文档 | ADR-0041 仍以 Node 为"现状"；249 篇 `docs/issues` 过程日志 | 以 Go 为准重写架构文档，过程日志归档 |
| 许可 | `LICENSE` 是 ISC，计划文档写 Apache-2.0，README 无许可段 | 统一为一种并写进 README |
| 供应链 | Node 有 SBOM/audit 脚本；Go 无 govulncheck/SBOM/签名 | 加 `govulncheck` + Syft + Cosign |

## I 构建与实测（2026-12-08）

| 项 | 结果 |
|---|---|
| 工具链 | Go 1.27.3（官方 zip，未改系统 PATH）；Vite 构建前端 |
| 产物 | `bastionsql.exe` 39.3 MB（CI 门槛 48 MB）；`web/dist` 入口 281 kB、CSS 33 kB、CodeMirror 334 kB |
| 启动 | `bastionsql.exe demo --host 127.0.0.1 --port 4174`；`/readyz` 返回 role=all、sqlite、7 个迁移、WASM 预热 1167 ms |
| 数据面 | 邮箱脱敏为 `l***@example.com`；编排令牌访问 `/svc/*` 返回 401；OBO 委托后 2 行、缺委托令牌 401 |
| 字段护栏 | 请求未授权字段返回 `BASTION_FIELD_DENIED` + remediationHint |
| MCP | initialize / tools/list / tools/call 全通，返回 structuredContent |
| 写路径 | dry-run 返回 estimatedRows；无 `Idempotency-Key` 被拒；同键重放 `replayed:true` |
| 控制面 | admin/demo 登录 + CSRF 正常；消费令牌 403；无 CSRF 的 POST 403 |
| UI | 1440×900 与 390×844 均正常，控制台 0 错误；中文界面仍混出 `PROPOSED / FAIL / SQL template modified` |
| 修复前缺陷 | `/auth/device` 404；写审批单无签发入口（两处均已在本地修复） |
| 本地修复 | `/auth/device` 由 SPA 提供并预填 user code；新增审批单签发/审批/撤销接口与 `bastionsql ticket` CLI；未审批的票据不可消费 |

> 以上为 SQLite demo 模式实测；PG 模式、MySQL、多副本与浏览器 E2E 未覆盖。

## J 建议路线图

| 优先级 | 时间 | 动作 | 预期收益 |
|---|---|---|---|
| P0 | 2 周 | 归档 Node、统一入口；补写审批单签发/撤销；入站 TLS 与 compose 安全默认值；CI 补 PG/MySQL/E2E；文档与工具名对齐；许可统一 | 让"能跑通"变成"能交付"，CI 真正拦住回归 |
| P1 | 1–2 月 | 飞书/企微/LDAP；拆分 StudioView + 前端测试 + a11y；后端 reason code 国际化；调用记录保留 | 可进入国内企业试点，前端可持续迭代 |
| P2 | 1 季度 | python-transform 沙箱；签名快照 / Redis 限流；外部安全审计；端到端压测与 soak | 多副本规模化与合规交付 |

## K 如果只做三件事 {span=2}

1. **先把"哪个是产品"说清楚**：Node 原型归档、根入口收敛，否则每个新人和每个 Agent 都要先猜一遍。
2. **补齐安全默认**：入站 TLS、compose 去掉默认口令；写审批的签发与撤销已在本地补齐，仍需提交并补 PG 集成测试。
3. **把 CI 变成真正的验收门**：PG 16、MySQL、浏览器 E2E 进流水线；微基准不能替代端到端压测。

> 企业身份（飞书/企微/LDAP）顺延为 P1 第一项；它决定落地范围，但前提是 P0 的缺口先补上。

> 不建议现在做：继续堆新功能、扩大自研密码学、用微基准数字做容量承诺。
