# Review 54：补齐 Phase 0 验收证据

review-51 部分代码已完成，但 A06、审计解析和未登记数据源明确用例、N1–N11/O1–O13 证据表未完成，Phase 0 不接受。实现者 DeepSeek V4.1 Flash，继续原 review-51 文件范围，不改 auth/session、operations、PG Store、package、前端。

1. 认证失败限流必须有实际 HTTP 测试：阈值与 Retry-After、正确登录不受错误累计阻断、窗口恢复、多 IP 隔离、默认忽略伪造 XFF、可信代理规则、最多桶与清理、原始 token 不进桶键或错误、审计抑制且首次拒绝有记录、审计失败明确告警不泄密。桶满 LRU 淘汰可被大量 IP 绕过；说明当前单机边界并选择溢出共用桶或拒绝新增等有界安全策略，不能无保护放行。
2. /manage/audit 针对合法字符串 limit、默认与最大、零/负数/浮点/指数/非数字/重复参数/未知参数/越界做实际 HTTP 断言，传 Store 是数值。若时间筛选尚未支持，明确拒绝而非忽略；查询字段长度有界。
3. 未登记 datasource 即使注入 adapter 有同名 mock 表也拒绝；生产 src 无 mock 入口，fixture 保持可用。
4. settings 布尔值按启动解析结果报告，测试自定义 env 名与启动后环境变化，不返回秘密、长度、摘要。
5. 必须写 docs/issues/2026-10-04-productization-phase0-evidence.md，逐项对照第三轮 N1–N11/O1–O13 及前两轮未闭问题，列代码位置、具体测试和独立复核待验状态；真的后续阶段依赖写清，不把尚未测试写通过。
6. 维持退役池 close 纳入全部所有权、预算严格、失败可重试且已结束池无强引用泄漏；此前 21 项 datasource-fault 与实际 PG 8 项保持通过。

本包完成标准是上述全部完成、针对性与真实 PG 自然退出。全套 unit 当前 auth/session 契约文档另代理修复，不修改它，也不声称全套通过。
