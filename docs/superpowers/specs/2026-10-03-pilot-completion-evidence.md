# Pilot Completion Evidence: Governed Consumption MVP

**Date**: 2026-10-03  
**Status**: Draft — 待真实试点  
**References**:
- Architecture & Spec: [`2026-10-03-governed-consumption-mvp-design.md`](2026-10-03-governed-consumption-mvp-design.md)
- Product Direction: [`2026-10-03-ai-data-service-direction.md`](2026-10-03-ai-data-service-direction.md)
- Review & Findings: [`docs/issues/2026-10-03-gemini-mvp-review.md`](../../issues/2026-10-03-gemini-mvp-review.md)
- Test Suites: [`tests/server/pilot-acceptance.test.js`](../../../tests/server/pilot-acceptance.test.js)

---

## 1. 状态说明

本文件为按规格预留的试点验收证据记录。在真实业务团队和真实生产数据库接入完成前，标记为 **Draft — 待真实试点**。
当前原型阶段已完成基于内存/Mock 数据源的端到端自动化控制流验证，真实试点所需的组织命名、生产库连接及性能/工时对比数据标注为 `TBD（需真实试点填写）`。

---

## 2. 试点证据核对清单 (Pilot Evidence Checklist)

| # | 规格要求 | 当前状态 | 现状说明与测试证据 |
|---|---|---|---|
| 1 | **A named internal owner and a real consuming workflow** | Not started | TBD（需真实试点填写）。目前测试使用模拟角色标识。 |
| 2 | **A published service executes against an authorized real data source with parameterized input** | Automated (mock datasource) | 原型测试使用 Mock 数据源进行参数化与字段过滤验证。真实 PostgreSQL 执行环境接入中。 |
| 3 | **One business-system consumer and one Consumer Agent use that service with individually enforced bindings** | Automated (mock datasource) | 自动化验证了 HTTP 与 MCP 两种通道，基于各自的 Access Binding 限制回传字段。 |
| 4 | **Unauthorized data access and unauthorized activation are denied by the platform, independent of agent instructions** | Automated | 平台层硬拦截已验证：未认证 401、无绑定 403、字段越权 403、自提自审 403、审批过期 409、基准版本冲突 409。 |
| 5 | **Editing a draft cannot alter the Active Release; changed content cannot use a previous approval** | Automated | 自动化测试验证了草稿修改不影响生效 Release，内容哈希变化使旧审批失效 (409)。 |
| 6 | **Expected business results and explicit failure behaviour are checked against agreed examples** | Automated (mock datasource) | 参数校验失败返回 400，SQL 注入测试证明参数被安全转义，只读限制生效。 |
| 7 | **Rollback and its limits (definitions only, not data) are demonstrated** | Automated (mock datasource) | 自动化验证回滚仅重置 Release 指针，底层数据表记录保持不变。 |
| 8 | **Delivery and maintenance effort are compared with the team's current approach** | TBD（需真实试点填写） | 待真实试点团队上线后收集实际工时数据。 |

---

## 3. 当前自动化验证执行记录

```bash
# 执行当前自动化试点验收套件
node --test tests/server/pilot-acceptance.test.js
```

测试执行结果：
- 覆盖流程：Candidate 提案 -> 独立 Reviewer 审批 -> 激活 Release 1 -> 签发系统与智能体凭据 -> 分别配置 Access Binding -> HTTP 与 MCP 消费调用 -> 未授权拦截 -> 哈希篡改拦截 -> 回滚至 Release 1 -> 审计记录校验。
- 注意：当前运行依赖内存 Store 与 Mock 数据源适配器。

---

## 4. 交付与维护工时对比（真实数据待收集）

| 评估维度 | 当前现状（手工 Java/微服务方式） | DataAPI Studio 受控消费 | 差异与收益 |
|---|---|---|---|
| 交付周期 | TBD（需真实试点填写） | TBD（需真实试点填写） | TBD |
| Agent 接入成本 | TBD（需真实试点填写） | TBD（需真实试点填写） | TBD |
| 字段级权限与脱敏维护 | TBD（需真实试点填写） | TBD（需真实试点填写） | TBD |
| 审计与合规工作量 | TBD（需真实试点填写） | TBD（需真实试点填写） | TBD |
| 故障回滚恢复时间 | TBD（需真实试点填写） | TBD（需真实试点填写） | TBD |
