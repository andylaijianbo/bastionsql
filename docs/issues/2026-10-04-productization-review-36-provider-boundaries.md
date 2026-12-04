# Review 36：企业身份独立模块首轮复审

执行：DeepSeek V4.1 Flash；权限仍仅 providers、role-map、其测试/fixture 和 ADR-0028/0029，不进入共享服务、前端或其他模块。

## 主代理证据与修复要求

1. 独立执行 `node --test tests/server/auth-providers*.test.js`：73 项，71 通过、2 失败、0 跳过，自然退出。LDAP stable-id 查询 fixture 把同一个 GUID 的多条历史用户名记录当作多条当前目录实体，role-map deterministic 用例同时命中两个不同 team 却期望成功。修正 fixture/用例，使正向用例满足唯一实体和同 team 前提，同时保留真实重复 stable-id 拒绝及跨 team 冲突拒绝测试。不得放松生产唯一性和授权边界。
2. LDAP parseConfig 只在 ATTRIBUTE 模式加入 status.attribute，AD_UAC 模式没有请求 userAccountControl。真实目录在显式 attributes 查询时不会返回未请求字段，AD 认证将总是 unknown。两种模式都请求状态字段；增加只返回 requested attributes 的协议替身测试，以免宽松 fixture 掩盖问题。
3. shared.httpJson 的期限只覆盖 fetch 返回 response，随后 response.text 无期限、无体积上限。主代理实证 requestMs=20，body 延迟120ms 仍130ms后成功。期限应覆盖请求、读体、解析；有界响应体，超时 abort/cancel 并稳定分类。真实隔离 HTTP 服务验证 headers 到达后 body 黑洞、超大 body、中断，不能只假 fetch 立即 text。
4. errors.toProviderError 仍返回 arbitrary upstreamHint。主代理实证 new Error('RAW_SECRET_SENTINEL') 导致 JSON details.upstreamHint 原样含该值。上游可能直接回显密码/令牌，无键名 regex 无法证明脱敏。移除原始上游文本输出，只保留稳定类别/阶段及明确白名单代码；providerId/details 等也不得夹带输入秘密。测试任意原始字符串、嵌套值和 JSON/key=value 情况，日志亦零泄漏。
5. 严格检查各 provider 和嵌套配置未知字段、布尔/URL/TLS 类型；LDAP minVersion 限制 TLSv1.2/1.3，不得配置回 TLSv1。LDAP 属性名使用 RFC 合法 attribute description 校验，不能以管理员可配为由拼接未经约束的过滤器。TLS CA 数组逐项类型检查。
6. Feishu 注释声称完整端点/body/错误码已核官方，当前必须提交 ADR-0028/0029 的实际 primary-source URL/版本与已读对应字段证据。尤其 authorize/PKCE/token JSON 和状态旗标不能只引用路径而假定 body。若协议资料明确不支持的能力，不得宣布支持；真实企业租户验收仍保留。

## 验收

现有73项修正后全部通过，加上述针对性边界回归；真实 ldapts 导入不等于真实 AD 已验收，HTTP 黑洞证据与模拟协议证据分开标注。完成后交文件、命令与结果，不请求用户继续。
