# Review 50：企业登录的独立会话与一次性流程基础

review46已由root独立运行提供方109/109通过、0跳过、自然退出；该提供方包接受，真实企业与服务接入仍待验收。本包交同一DeepSeek V4.1 Flash，按review05准备无依赖基础能力，不提前改服务接入。

## 文件归属

只新增 `src/server/auth/session/**`、`src/server/auth/login-flow/**`、`tests/server/auth-session*.test.js`、`tests/server/auth-login-flow*.test.js`、`tests/fixtures/auth/session/**` 及必要独立接口说明。现有providers/role-map冻结，禁止改HTTP/index/config/CLI/frontend/store/migrations/cluster/governance/operations/package。不得把实现放入仅测试目录；测试repository fixture可在tests，生产模块只依赖明确注入的repository、当前账号读取、clock、密钥和审计事务接口。

## 完成标准

1. session使用至少256bit随机秘密，服务器repository只保存带域分离的摘要、accountId、签发/闲置/绝对期限/吊销/CSRF摘要；返回的普通记录不含rawsecret。只有签发那一次把秘密交调用者。默认期限明确且严格校验，续期不能超过absolute deadline，认证使用当前account状态/roles/team，零角色不得凭会话获得权限。拒绝consumer凭据/旧静态人员token冒充session；实例不得依赖process.env变化。
2. repository契约具有原子创建/条件续期/吊销/一次性消费，以及有界过期清理。不要写非原子get-delete序列并假称跨实例。提供内存测试fixture和可供现有三store实现的清晰契约；本包不伪称PG跨实例已经接入，真实PG接入由G1/G3后续包实现。测试两个manager共享同repository的续期与吊销可见性、并发争用只有一次消费。
3. Cookie与CSRF/Origin纯helper：HttpOnly/Secure/SameSite/Path约束，安全默认；本地HTTP例外仅显式loopback开发配置，不能凭请求伪造头降级。写操作origin必须精确允许且CSRF值与当前session绑定，恒定时间摘要比对。拒绝重复Cookie/过大header/控制字符；日志、稳定错误、普通JSON不返回凭据。
4. OAuth一次性state与code replay基础：state绑定浏览器/原CLI flow、provider/tenant/固定redirect、短期期限，敏感值只存摘要；错误provider/绑定/redirect不能交换，正确消费仅一成功。code摘要有期限及总数上限，盲目重试不能再换同code。PKCE秘密仅受控交换码调用者，不能暴露settings/UI/日志。此包不直接调用外部平台，也不编造真实成功。
5. CLI一次性浏览器/设备确认基础：独立高熵请求秘密与短期人类确认码（如使用短码必须独立限流/尝试上限），确认者必须是已认证本人，不能接收调用方伪造accountId。轮询间隔/总次数/过期/取消/原客户端绑定严格限制；批准后只有原客户端能够一次性取得session，未批准拒绝，凭据不进入url/log。不要假设飞书或LDAP原生device grant。
6. 所有输入使用白名单、正整数范围与长度上限，不修改调用者。注入存储失败/审计失败不能返回成功或留半完成状态；明确原子接口要求，不能吞异常。提供确实先失败的新测试及具体targeted命令、数量、自然退出；不跑其他代理仍修改的完整unit套件。

服务入口、JIT写账号、正式三store及共享失败限流、身份同步、CLI文件/UI登录后续按review05接入；本包的界限在文档明确，不能把新文件存在当G3已完成。无需企业租户信息即可完成此包。
