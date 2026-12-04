# Review 51：G0 剩余可实现项目集中交付

实施者原core DeepSeek V4.1 Flash，root reviewer。不再分开反复交付局部修复；本包完成以下所有项后返回供独立验收。引用review24、35R07、47，原review42保留历史事实。

## 最新独立证据

root四文件48/48、真实PG16.14安全8/8均通过并自然退出，PG自己的目录已清理，未复现代理报告的180秒停留。UI24/24与提供方109/109已独立通过，当前冻结其文件。

R05尚有root明确复现：域名从127.0.0.1切到127.0.0.2，旧池end永不resolve，新池正常；registry.close返回成功，旧池仍未关闭。close只收当前/临时/已失败池，没有收正在退役池。源码还以Map永久保留所有ended池，retirePool失败时finally删除state.endPromise(null)而非原tracked promise，导致退役集合累积；预算选项仍未实际校验，不能只在报告称严格。

## 本包完整要求

1. 全部当前/临时/正在退役/失败池属于统一有界生命周期。所有未完成池纳入close，不能成功后仍有未结束退役池；记录须不无限保留已关闭池，可WeakMap保存完成状态且Set只持未完成池。用root上述复现、新DNS频繁切换、同步end throw、实际关闭超时后重试验证；所有预算严格正整数及上限、无效选项拒绝。既有实际PG8项保持通过。
2. review24 A06：管理认证失败有真实有界IP桶和清理/恢复/Retry-After，不按rawtoken无限分桶，不信伪造代理头；超过阈值不继续每次写失败审计，审计失败有安全告警而不静默假称成功。先单实例准确标注，G2另接PG共享。
3. review01/35 R07：删除生产seedMockTable/getMockTable/mockDatabases入口与adapter.mockDatabases越过已登记数据源路径，测试只从自身helper seed并注入真实adapter契约。生产src不得依赖tests，测试覆盖“未登记datasource即使adapter有同名mock表仍拒绝”。修改既有相关测试fixture调用者，但不改已冻结UI。
4. settings真实secrets.secretKeyConfigured/paramHashKeyConfigured来自启动实际解析的provider，不暴露秘密/长度/摘要，不读后来改变的env当生效配置。保持UI已有兼容读取字段，真实HTTP覆盖权限、false/true、env后改不影响。
5. review47审计查询严格HTTP解析、limit默认/上限/重复/未知字段、时间格式、角色权限与脱敏；Store内部维持number契约。
6. 写第三轮N1..N11/O1..O13逐项证据表（可新增docs/issues/2026-10-04-productization-phase0-evidence.md），引用实际测试标题/命令及范围；前两轮未关闭项也列明。完整MCP现代协议/共享限流服务集成后续G6/G2，当前最低修复及如实文档不得遗漏。不要把50清单/单位数量当全部验收。

## 权限与验收

core可改既有src/server/index/config/http/identity/datasource/execution/store memory/sqlite、CLI及其server/CLI测试与上述证据文档；不改PG store/migrations/harness/cluster/providers/auth-session/governance/operations/package/frontend。PG仅自身pg-datasource-security安全测试允许。

先失败用例再修复，targeted与CLI测试和实际PG8自然退出；勿跑别的agent仍写的完整unit。root之后统一运行完整unit、PG组合、UI24并复核源码，成功才准G0验收和G1正式集成。未通过自己修好，不以推测某处句柄泄漏或缺测试停止交付。只读确认原已残留进程身份，不任意终止其它任务或既有MySQL服务。不得绕过之前自动审批拒绝的两处PG目录清理。
