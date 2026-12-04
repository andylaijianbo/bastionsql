# 产品化第五轮要求：企业身份与登录

**状态**：预备规格；基础Store和协调器验收后按模块实现。  
**执行者**：DeepSeek V4.1 Flash；**复审**：主代理。Goal G3，Phase 3，ADR-0028/0029先写。

## 1. 身份、角色与配置

- 人员、服务账号、consumer分别建模；`dapi_` consumer继续现有HTTP/MCP，不能通过人员登录API冒充消费者。服务账号必须显式kind，静态`dpat_`仅此用途；原有人员token迁移窗口明确配置和关闭，默认不永远保留。
- 外部身份唯一键为provider+tenant/corp+不变用户标识。不得按显示名称/邮箱合并账号，跨企业同userid不可串号。LDAP实际不变属性、飞书app/tenant范围、企业微信corp范围需要可配置并官方核对。
- JIT新用户默认无角色，状态active不等于可访问。现有createAccount允许零角色外部人员但所有授权必须deny；服务账号role仍严格校验。角色映射按稳定组/部门标识，配置变更有审计；未知角色/重复规则/无团队拒绝配置。
- 统一 `authorize(actor,action,resource)`，platform-admin系统范围，api-admin明确授权范围，reviewer仅团队审核读取，developer仅团队维护，auditor只读审计；无角色无权限。必要权限清单和测试不能散落在路由模糊字符串中。
- 配置 schema分身份提供方、组映射、session、service-token、local-emergency；配置里秘密引用环境变量或key-provider，不在settings返回秘密。未配置提供方不展示登录按钮。

## 2. 会话

- 新sessions repository在memory/sqlite/PG契约中一致，token只存摘要，绝对期限与闲置期限可配置、默认明确；续期不能无限延长绝对期限。使用会话时从当前账号重取roles/team，停用立即拒绝。
- Web安全Cookie：HttpOnly、SameSite、Secure，明确本地HTTP开发例外；写操作CSRF/Origin保护。不要把会话或provider refresh token放localStorage。凭据及code/state从错误/日志/URL跳转清除。
- login/logout/renew/whoami公开和私有边界明确，失败不区别泄露账号存在性，认证失败限流共享PG，requestId审计不保存密码。logout实际吊销服务器session。
- CLI `dataapi login/logout`：浏览器一次性流程或服务端设备确认流程，随机高熵短期码、轮询限制/到期/一次性使用、关联原客户端，不假设飞书LDAP原生支持OAuth device grant。CLI文件使用当前用户权限，日志/JSON不意外输出凭据。
- bootstrap与本地应急流程留至少一个有效恢复入口，禁止工作台用静态人员token作为永久正式方案；保留旧数据升级路径且通过测试。

## 3. 身份同步

- provider契约：authenticate、fetchGroups、isActive/refreshIdentity；同步不仅停用，还重新计算role/team。组移除与配置映射改动也作用旧session；同一内部用户不同登录来源不能把较高权限误转给不受信来源。
- PG协调job执行，记录最近成功/失败，不将provider网络故障误认为离职。身份状态未知时按明确短期缓存/过期拒绝策略，不能无限保有旧高权限；手动sync仅admin，返回汇总不泄露秘密。
- 测试mock provider用于逻辑验证，不放src mock账号；真正提供方明确实现模式和已验证/待验证状态。

## 4. LDAP/AD

- 使用维护中的LDAP库（可用ldapts，执行者核对官方API再锁版本），TLS验证开启，LDAPS/StartTLS必须升级成功后才bind，CA可配置；不允许rejectUnauthorized:false。
- 服务只读bind搜索唯一用户DN/不变id，再新client用用户密码bind；拒绝空密码（避免匿名bind）、多条匹配、无唯一id；密码不保存、不审计。
- RFC4515过滤转义；DN安全构造，配置searchBase/userAttribute/groupAttribute验证。嵌套组展开有深度/数量上限、visited防循环。AD禁用标志/OpenLDAP状态方式显式配置，不能硬套memberOf或sAMAccountName到所有目录。
- 超时、连接数、错误分类、证书错误拒绝、解绑释放。真实OpenLDAP容器CI测试不skip；Windows无容器时仍完成协议测试/配置，但明确真实bind待环境（可准备CI，不能声称远程CI已执行）。AD另需最后真实目录验收。

## 5. 飞书/企业微信

- 先记录官方授权/token/用户/组织状态API来源与版本；不得自创OIDC issuer或假设官方支持所有OIDC特性。云/私有地址仅明确白名单HTTPS配置，防止恶意地址SSRF。
- authorize请求state与发起浏览器或CLI请求绑定、短期一次性使用，redirect_uri固定已配置地址；code不能重复接受。校验企业/应用/用户标识，不根据调用方传入身份字段创建admin。
- server换code和取身份使用超时/重试边界（code消费不盲目重试）、错误稳定脱敏；scope不足显示配置错误，不转为空组当已验证。
- 部门/账号停用接口受企业通讯录权限限制，能力缺失时明确失败或待配置；不能仅凭登录成功推定离职同步可用。
- 网络分开记录：浏览器访问授权页/返回Studio，Studio出口调用平台，平台额外域名/企业可信IP验证。登录浏览器返回不一概要求Studio暴露公网。
- provider本地HTTP模拟服务/录制回放验证code/state/replay/tenant隔离/禁用与权限变化；真实应用凭据、授权范围、域名、回调、停用同步留最终验收。

## 6. 必须验收

JIT零权限；角色合法性/同名跨provider隔离；已登录管理员移出组后在配置窗口内降权；停用/注销/过期/绝对到期/续期；跨实例session有效且吊销一致；CSRF/Origin/state重放/凭据日志脱敏；TLS不升级拒绝、空LDAP密码拒绝、过滤注入转义、nested循环有界；service token到期/来源IP/轮换；主要角色Web登录/权限变化/CLI一次性流程。

每个提供方逐项标“真实协议测试通过/模拟回放通过/企业环境待验收”，不把未配置项作为整体完成证明。

参考：LDAPts 官方 https://github.com/ldapts/ldapts ，OAuth安全标准 https://www.rfc-editor.org/rfc/rfc9700.html ，飞书登录官方 https://open.feishu.cn/document/common-capabilities/sso/api/obtain-oauth-code 。真实接口实现前执行者必须重新核对当前官方文档。
