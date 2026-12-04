# 产品化第六轮要求：多环境、治理与数据源

**状态**：预备规格；G3 基础能力验收后实施，真实企业验收继续待确认。  
**执行者**：DeepSeek V4.1 Flash；**Reviewer**：主代理。先写 ADR-0030/0031/0032。

## 1. 多环境

环境dev/test/prod是显式允许集，candidate/approval/release/active pointer/binding/datasource/invocation带环境；旧数据迁移为prod并说明。activeReleaseNo不能继续是全API唯一指针。版本号与不可变记录标识规则写ADR，不能覆盖跨环境/回滚历史。API ownerTeam不因环境消失。

发布与审批绑定candidate内容hash、环境和政策版本；dev批准不能prod激活，binding不能借caller输入环境提升。HTTP以确定路径/固定服务配置选环境，正文/查询不覆盖可信环境；旧 `/svc/…` 明确固定prod兼容，可新增 `/svc/{environment}/…`，路由冲突按环境校验。MCP session/catalog也固定允许环境，工具不通过可控params任意切换环境。

PG/sqlite version migration和全部Store contracts同步。跨环境数据源不允许执行；需要共享的业务库也作为各环境独立配置、明确白名单与凭据。global roles不等于跳过生产审批。

## 2. 审批政策文件

版本化policy文件（例如 `config/approval-policy.yaml`）有严格schema、稳定rule id、风险条件、required role/count；unknown/invalid启动失败，settings只读生效policy hash/version/source。只读与字段Denied等硬安全要求不可通过policy关闭。不要实现任意JS表达式执行。

固定内建安全规则继续强制；审批人数要求不同actor，proposer不计，失效role/离职approval重查，policy变化使旧approval stale而不能无条件激活。状态变更/变更policy审计同一事务。变更政策的仓库校验要求有效ADR引用；文档变更不能绕过测试。

## 3. 影响分析与消费生命周期

激活前计算被影响consumers/bindings、字段新增/删除/Denied变化、环境和当前base；计算结果仅授权团队/admin可见，不能泄露其他消费者秘密。审批页面读取实际服务结果，空/无权限/失败分别显示。

consumer credential强制合理未来expiresAt（明确默认TTL和最大TTL），invalid date拒绝，不允许NULL永久；getByHash认证检查consumer状态与credential撤销/过期，实际lastUsedAt更新。轮换生成新摘要、一次性返回原token、旧token立即撤销或有显式有界重叠期；审计失败撤回轮换。

到期提醒/长未使用/审批SLA通过有界通知outbox+PG job协调，幂等键防重复；失败retry/backoff/最大次数/死信可查，秘密脱敏、timeout、目的地白名单防SSRF。飞书/企业微信机器人与邮件均使用配置credentials引用，未配默认禁用不宣称已发送。真实接收方/升级规则/至少一次真实发送保留最终决策与验收，不从模拟记录虚构。

## 4. 数据源适配器

明确register/testConnection/executeQuery/close契约，所有数据库强制参数绑定、只读transaction、server timeout、maxRows+1截断、字段权限/错误分类；production adapter没有mock seed方法。不同dialect的SQL静态分析必须对应dialect，不能继续用PG语法假装支持MySQL。

MySQL使用官方维护客户端（例如mysql2，锁版本并核对官方参数/API），连接/TLS/DNS/pool边界与PG等价；不在业务SQL拼接参数，也不允许multiStatements或调用方connection.options覆盖只读/timeout。可注入adapter支持逻辑测试，真实PG/MySQL一致性套件需实际DB；准备MySQL CI service与本地隔离启动方式，不有环境时明确真实测试未验收。

SQL Server/Oracle/ClickHouse按实际需求决策后续，不伪装已支持；MySQL是路线图必选验证，代码和真实环境验证分别跟踪。

## 5. 验收

- 每种Store环境隔离、并发发布、rollback/re-publish历史、dev审批不能激活prod、binding/datasource环境不匹配拒绝。
- policy unknown/rule非法/人数不足/自审批/role失效/政策变化/缺ADR拒绝；只读硬规则不能放松。
- impact准确且团队隔离；credential日期/吊销/轮换/审计失败/lastUsedAt；通知重试/幂等/超时/URL边界/禁用。
- PG/MySQL真实注入/写拒绝/超时/截断/关闭/错误脱敏；mock测试不得计作真实一致性验证。
- UI审批收件箱、环境选择、影响预览及角色权限Playwright实际执行。
