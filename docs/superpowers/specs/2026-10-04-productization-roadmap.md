# DataAPI Studio 长期产品化路线图

**日期**：2026-10-04
**前提**：长期正式产品；部署形态为**单机或内网集群**；企业身份需支持 **AD/LDAP、飞书、企业微信**。
**关联**：[MVP spec](2026-10-03-governed-consumption-mvp-design.md)、ADR-0016..0025、审查文档 [第一轮](../../issues/2026-10-03-gemini-mvp-review.md)、[第二轮](../../issues/2026-10-04-gemini-fix-review-and-settings-gaps.md)、[第三轮](../../issues/2026-10-04-gemini-third-review.md)

> [!IMPORTANT]
> **执行规则（给 Gemini）**
> 1. 每个阶段以"验收门槛"为准，门槛未全部通过不得宣布完成，也不得进入下一阶段（Phase 0 与 Phase 1 可并行）。
> 2. 不得编造人员、数字、业务场景；无真实数据写 `TBD`。
> 3. 每个新决策先写 ADR，再写代码；与现有 ADR 冲突时写"修订 ADR"。
> 4. 设置/治理页面只展示服务器真正强制的状态（ADR-0024）。
> 5. 测试里"跳过"不算通过；CI 中依赖外部服务的测试缺环境即失败。
> 6. 前三轮审查文档里的 P0/P1 项是 Phase 0 的内容，不因长期规划而降级。

---

## 1. 已确认的约束与由此带来的决策

| 约束 | 决策 | 需要的 ADR |
|---|---|---|
| 单机**或**内网集群 | **PostgreSQL 为正式 Store**；SQLite 降级为"本地开发/单机试点"，且标注为过渡方案。无状态服务实例 + 共享 PG，前置内网负载均衡 | ADR-0026 修订 ADR-0025 |
| 集群 | 限流、会话、定时任务（保留清理）必须集群安全：限流用 PG（或可选 Redis）计数；定时任务用 PG advisory lock 选主 | ADR-0027 |
| 企业身份 | 引入**身份提供方（IdP）抽象**，支持 LDAP/AD、飞书、企业微信；本地账号仅保留 bootstrap 与应急管理员 | ADR-0028 |
| 内网 | 默认不依赖公网；IdP 回调、依赖安装、模型/文档均需考虑离线；TLS 终止由内网网关或服务自身负责 | ADR-0029 |

> 说明：Consumer（业务系统/Agent）的凭据体系**不接入** IdP——它们是机器身份，继续使用 `dapi_` 凭据（后续可扩展 mTLS / OAuth client credentials）。IdP 只用于"人"（作者、审核人、管理员）。

---

## 2. 目标架构（正式形态）

```mermaid
flowchart LR
  subgraph Users["人（作者/审核/管理员）"]
    U1["工作台 Web"]
    U2["CLI"]
  end
  subgraph IdP["企业身份"]
    LDAP["AD / LDAP"]
    FS["飞书"]
    WC["企业微信"]
  end
  subgraph Consumers["消费方（机器）"]
    C1["业务系统 HTTP"]
    C2["AI Agent MCP"]
  end
  LB["内网负载均衡 / TLS"]
  subgraph Cluster["Studio Server 实例 × N（无状态）"]
    AUTH["Identity 适配层"]
    MGMT["Management API"]
    EXEC["Execution Service"]
    MCP["MCP / HTTP 通道"]
  end
  PG[("PostgreSQL<br/>元数据 + 审计")]
  DS[("业务数据源<br/>PG / MySQL / SQL Server / ...")]
  U1 --> LB
  U2 --> LB
  C1 --> LB
  C2 --> LB
  LB --> Cluster
  AUTH --> LDAP
  AUTH --> FS
  AUTH --> WC
  Cluster --> PG
  EXEC --> DS
```

---

## 3. 身份与权限设计（新增，重点）

### 3.1 IdP 适配器接口

```text
interface IdentityProvider {
  id: string                       // "ldap-corp", "feishu", "wecom"
  type: "ldap" | "oidc-feishu" | "oauth-wecom"
  authenticate(input) -> ExternalIdentity   // 校验凭据/授权码
  fetchGroups(externalId) -> string[]       // 部门/用户组
  isActive(externalId) -> boolean           // 离职/停用检查（定期同步用）
}
ExternalIdentity = { providerId, externalId, displayName, email?, groups[] }
```

要求：
- 内部账号表保存 `(providerId, externalId)` 到内部 `accountId` 的映射；**首次登录自动创建（JIT）**，默认无任何角色，直到被映射规则或管理员授予。
- **角色映射**：管理员配置"外部组 → 内部角色/团队"（如 `CN=dataapi-reviewers` → `reviewer`；飞书部门 `数据平台部` → `developer-owner` 且 team=`data-platform`）。登录时按映射**重新计算**角色，不在 token 里固化（对应第三轮 N2）。
- **离职/停用**：定时同步（默认每 1 小时，集群中只有一个实例执行）检查 `isActive`；失效则停用账号并吊销其所有会话/token，写审计。
- 会话：登录成功签发服务端会话（短期，默认 8 小时，可续期）；CLI 使用**设备码或浏览器登录**换取短期 token，不再长期持有静态 token。
- 保留 `dpat_` 静态 token，仅用于 CI/自动化服务账号，要求：必须绑定"服务账号"（非人）、必须有过期时间、可轮换、可限制来源 IP。

### 3.2 各 IdP 的实现要点

| IdP | 方式 | 要点 |
|---|---|---|
| **AD / LDAP** | LDAPS 绑定认证（搜索用户 DN → 用户密码 bind）；`memberOf` 或组搜索获得组 | 必须 TLS（LDAPS/StartTLS）；服务账号只读；用户名转义防 LDAP 注入；连接池与超时；嵌套组展开可配置；密码不落盘不进日志；登录失败限流与锁定策略遵循 AD |
| **飞书** | OAuth2 授权码登录（内网可达飞书开放平台或使用私有化部署的地址，**需确认**） | 校验 `state`；按 `open_id/union_id` + tenant 映射 externalId；通过通讯录接口取部门；用户停用检测 |
| **企业微信** | OAuth 网页授权 / 扫码登录；通讯录获取部门 | 校验 `state`；`userid` 作为 externalId；所需应用与通讯录权限由管理员配置；停用检测 |

> [!WARNING]
> 飞书/企业微信的 OAuth 回调通常需要**公网可访问的回调域名**或企业内网到云端的出口。内网集群部署需要与你们的网络团队确认：(a) 是否允许出口访问对应开放平台；(b) 回调地址如何到达内网服务。该点会影响是否把它们列为 Phase 3 的必选项。**需要你确认。**

### 3.3 授权模型（从"硬编码角色"升级）

- 角色保持：`platform-admin`、`api-admin`、`reviewer`、`developer-owner`；新增 `auditor`（只读审计，不可管理）。
- 资源范围：**团队（team）** 为一等对象；API 属于团队；权限判断统一走 `authorize(actor, action, resource)` 单一函数，所有路由经过它（杜绝各路由自己写判断，对应第三轮 N3/N4）。
- 环境：`dev / test / prod` 为一等概念；binding、release、数据源都带环境，激活按环境分别审批（Phase 4）。
- 审计：所有授权决策失败与管理写操作写审计，包含 `providerId`、`externalId`。

---

## 4. 分阶段路线图

### Phase 0 —— 安全底线与"真完成"（对应前三轮审查全部 P0/P1）
**目标**：现有单机版本达到"可信"：没有后门、没有假数据、配置真实生效。

内容：第一、二、三轮审查文档中的所有 P0/P1 项（权限范围、token 吊销与角色快照、数据源 SSRF 与连接白名单、移除生产 mock、配置真实生效、执行层上限、SQL 分析 tokenizer、审批/回滚/hash、MCP 通知、工作台模式探测）。

**验收门槛**
- 三份审查文档附带的"新增测试清单"全部实现并通过（共约 50 条）。
- PG 集成测试在 CI 中**必跑**且通过（注入、超时、只读、截断、`options` 注入被忽略）。
- `grep -R "tests/" src/` 为空；无 `DATAAPI_TEST_*` 变量出现在 `src/`。
- 证据文档保持 Draft，不含任何编造内容。

### Phase 1 —— 正式 Store：PostgreSQL + 迁移（可与 Phase 0 后半并行）
**内容**
- 实现 `createPostgresStore(config)`，与 Store 接口一致；表结构、索引、约束与 SQLite 版本等价。
- 迁移框架：有序版本化迁移、迁移锁（集群中只有一个实例执行）、`/readyz` 校验版本、"库版本高于代码版本拒绝启动"。
- `releases` 表数据库层不可变（触发器/权限）；`audit_events`、`invocations` 只追加。
- 事务：propose / approve / activate / rollback 与审计在**同一事务**内，审计失败则整体失败（对应 O3）。
- 从 SQLite 导出/导入工具（试点数据迁移）。
- ADR-0025 修订为"仅单机试点/开发"。

**验收门槛**
- 同一套 Store 契约测试（`tests/store-contract/*.test.js`）对 memory / sqlite / postgres 三个实现全部通过。
- 两个服务实例连接同一 PG：在实例 A 激活 release，实例 B 立即可调用；并发激活同一 API 只有一个成功（`409`）。
- 迁移测试：从上一版 schema 升级成功；失败时回滚；并发启动只有一个实例执行迁移。
- 备份恢复演练脚本与文档（`pg_dump` / 恢复后服务可用，调用记录完整）。

### Phase 2 —— 集群安全化
**内容**
- 限流：改为 PG（或可选 Redis）共享计数，滑动窗口；多实例下总速率不超过 binding 上限（允许小误差并文档化）。
- 定时任务：保留清理、IdP 同步、数据源健康探测，统一用 advisory lock 选主，记录最近运行状态到 `/manage/system/jobs`。
- 无状态化：除缓存外，实例不持有会话/限流/任务状态；缓存（如 active release）有明确的失效策略（发布/回滚时通过 PG `LISTEN/NOTIFY` 或短 TTL）。
- 数据源连接池：按实例并发上限与总连接数预算配置，避免 N 实例 × 池大小压垮业务库。
- 优雅停机：停止接收新请求、等待在途请求、释放连接。

**验收门槛**
- 双实例集成测试：限流在两实例间共享；停止一个实例不影响另一个；清理任务只被一个实例执行。
- 负载测试脚本与基线报告（真实数字，写入 `docs/perf/`，不得编造）：给出 p50/p95、最大并发、每实例连接占用。
- 发布/回滚后 ≤ 配置的秒数内所有实例生效（测试断言）。

### Phase 3 —— 企业身份（LDAP/AD、飞书、企业微信）
**内容**：按 §3 实现。顺序：IdP 适配器框架 + 角色映射 → LDAP/AD → 会话与 CLI 设备码登录 → 离职同步 → 飞书 → 企业微信（后两者视网络条件，见 §3.2 警告）。

**验收门槛**
- 适配器契约测试：用 mock IdP 验证 JIT 创建、角色映射重算、停用同步、会话过期。
- LDAP：对容器化 OpenLDAP（CI）做真实 bind 测试：成功/错误密码/用户不存在/组变更后角色变化/LDAP 注入字符串被转义。
- 飞书 / 企业微信：用官方沙箱或录制回放测试授权码流程；`state` 校验、重放攻击、过期 code 均被拒绝。
- 禁用外部账号后，其会话在下一个同步周期内（或手动触发）失效；审计有记录。
- 本地账号仅 bootstrap/应急管理员可登录，并且可通过配置整体关闭。
- 工作台：登录页展示已配置的 IdP；CLI 支持 `dataapi login`。

### Phase 4 —— 治理深化与多环境
**内容**
- 环境一等公民：`dev/test/prod` 的 release、binding、数据源分环境；prod 激活必须有 prod 审批，低环境可放宽（策略可配）。
- 审批策略引擎：规则定义（风险 → 所需角色/人数）从代码常量迁移为**版本化的策略文件**（有 schema 校验、变更走 PR + ADR；运行时只读展示，符合 ADR-0024）。
- 审批 SLA 与通知：待审提醒（飞书/企业微信机器人、邮件）；超时升级。
- 变更影响分析：激活前展示将受影响的 consumers / bindings / 字段差异。
- Consumer 生命周期：凭据轮换、到期提醒、`expiresAt` 强制、最近使用时间、长期未使用告警。
- 数据源适配器接口（`DataSourceAdapter`）与一致性测试集；新增 MySQL 适配器作为验证（再按需 SQL Server / Oracle / ClickHouse）。

**验收门槛**
- 适配器一致性套件在 PG 与 MySQL 容器上都通过（参数化、超时、只读、截断、错误映射）。
- 策略文件改动能被测试检测并要求 ADR 引用；未知规则/字段启动失败。
- 通知渠道有 mock 与一次真实环境验证记录。
- 环境隔离测试：dev 的审批不能激活 prod；dev binding 不能调用 prod release。

### Phase 5 —— 可观测、合规与运维
**内容**
- 指标（Prometheus 格式）：请求数/错误码/延迟/限流命中/数据源连接池/任务状态；结构化 JSON 日志含 `traceId`；可选 OpenTelemetry trace。
- 审计合规：审计事件哈希链（防篡改检测）、定期导出、保留策略可审计、`auditor` 角色只读；PII 与凭据绝不入库（持续测试）。
- 密钥管理：加密密钥版本化与轮换（重新加密工具）；支持从 KMS/Vault 取主密钥（先定义接口，文件/环境变量为默认实现）。
- 部署产物：Dockerfile（非 root、只读文件系统）、Helm/Compose 示例、配置参考、升级与回滚手册、备份恢复手册、容量规划指南。
- 供应链：依赖扫描、锁文件校验、SBOM；`node-sql-parser` / `pg` 升级流程。
- 威胁模型文档 + 一次外部或内部渗透测试，问题闭环。

**验收门槛**
- `/metrics` 暴露上述指标且有测试；告警规则示例文件。
- 审计哈希链校验命令 `dataapi audit verify` 能发现被篡改记录（测试里手工篡改一条）。
- 密钥轮换演练：旧密钥加密的数据源凭据可被重新加密，服务无中断。
- 在干净环境里按手册从零部署到可用（由第二个人或脚本执行，记录实际步骤耗时）。

### Phase 6 —— 协议与生态
**内容**
- MCP：Streamable HTTP（会话、SSE、`tools/list_changed`），协议版本协商，与主流客户端互通测试。
- 消费端：OpenAPI 文档自动生成（按 consumer 的 binding 过滤）、SDK 示例、`/svc/_catalog` 增强（含 freshness、字段说明）。
- 机器身份增强：Consumer 支持 mTLS 或 OAuth client credentials（可选）。
- 工作台：审核收件箱、变更对比、调用记录分析、设置页完全服务器化。

**验收门槛**：至少两种真实 MCP 客户端连通并完成 `tools/list` / `tools/call` / 列表变更通知；OpenAPI 文档通过校验器；Playwright 覆盖主要角色路径。

---

## 5. 需要补写的 ADR 清单

| ADR | 主题 |
|---|---|
| 0026 | PostgreSQL 为正式 Store；SQLite 仅限开发/单机试点（修订 0025） |
| 0027 | 集群模型：无状态实例、共享限流、advisory lock 任务、缓存失效策略 |
| 0028 | 身份：IdP 抽象、JIT、角色映射、同步与会话、静态 token 的限定用途 |
| 0029 | 网络与 TLS：内网部署假设、回调、出口策略、反向代理信任 |
| 0030 | 环境模型（dev/test/prod）与按环境审批 |
| 0031 | 策略文件化（风险规则/审批规则版本化）与 ADR-0024 的关系 |
| 0032 | 数据源适配器接口与一致性测试 |
| 0033 | 审计哈希链、保留与导出 |
| 0034 | 密钥管理与轮换 |
| 0035 | 可观测性约定（指标命名、日志字段、trace） |

---

## 6. 需要你确认/提供的信息

1. **飞书/企业微信的网络条件**：内网集群能否访问对应开放平台？回调地址能否被浏览器访问到？若不行，是否使用私有化版本或仅用 LDAP/AD 登录、飞书/企业微信只作为通知渠道？
2. **LDAP/AD 细节**：是 AD 还是 OpenLDAP？用户名属性（`sAMAccountName` / `userPrincipalName`）、组结构（是否嵌套）、是否强制 LDAPS？
3. **规模预期**：团队数、API 数、峰值 QPS、业务库类型与数量（决定 Phase 2 的容量目标与 Phase 4 适配器优先级）。
4. **合规要求**：审计保留年限、是否需要导出到 SIEM、是否有等保/内控要求。
5. **首批真实试点**：负责人团队、业务场景（用于替换证据文档里的 `TBD`）。

---

## 7. 与现有 Gemini 工作的衔接

1. 先让 Gemini 完成 **Phase 0**（三份审查文档），此时不动存储。
2. Phase 0 通过我的复审后，再启动 **Phase 1**；Phase 0 后半的"配置生效""迁移/WAL"可直接作为 Phase 1 的前置。
3. 每个阶段开始前，我先出该阶段的**详细 spec**（接口、表结构、错误码、验收测试清单），Gemini 照 spec 实现，我按验收门槛复审，并继续把问题写成 md。
