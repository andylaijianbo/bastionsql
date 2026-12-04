# Review 53：登录取消、容量、秘密与身份边界

Reviewer 独立复跑此前 49 项通过，但以下实际复现证明尚未验收。继承 review-50 范围；实现者限定 DeepSeek V4.1 Flash。不得改现有 provider、HTTP、CLI、Store、package 或其他代理文件。

## 已确认的实际失败

同一 in-memory store、state/code TTL 30000、maxCodesPerProvider=1、固定 HTTPS redirect：begin(pkce:true) → cancel → consume，取消返回 true 但 consume 仍成功；两个不同 code 同时 claimCode 均成功。输出为 `{cancelled:true,consumedAfterCancel:true,beginExposesVerifier:true,storedPlaintextVerifier:true,codeCap:1,acceptedCodes:2}`。

## 必须完成的修改与验收

1. OAuth consume 原子条件必须包含 pending、未过期、所有绑定及 purpose；取消与消费竞态只允许一个成功，取消后永不交换。合法 expiresAt 必须有限有效，非法记录拒绝。
2. code 容量按 provider+tenant 原子预留，不能 count 后 put；两并发容量 1 只成功一个，不同 provider 独立，并另设总体容量。state、CLI 请求与尝试桶也必须总体有界，过期清理有界，不能靠任意 actor/provider ID 生成无限桶。更新注入 repository 契约和 fixture，保留最终共享 Store 可实现性。
3. PKCE verifier 不得 begin 返回或明文持久化。begin 仅返回 challenge 与 S256；注入可信加密接口保存密文，仅受控单次 consume 返回 verifier。缺加密配置时明确拒绝 PKCE，不降级、不读 env、不将 verifier 单向摘要当可恢复存储。记录、日志、inspect、错误不得泄露原文。
4. CLI approver 不能凭客户端传入 sessionId/accountId 字符串认定已认证。注入可信 session 身份读取，approve/claim 重新核对当前账号启用和会话有效；伪造快照、撤销会话、停用账户、body 选择其他账户全部拒绝。claim 不伪称已经签发正式会话，后续服务整合保持单次领取与签发原子性契约。
5. issue 必须通过真实注入 transaction/work unit 共同创建会话与写审计；create 后 audit 然后补偿 revoke 不能代替原子提交。审计失败、提交失败无残留可用会话，补偿失败路径不再作为正常安全保证。renew/revoke/consume 的授权与审计约束也明确记录。
6. authenticate/renew/verifyCsrf 对 revoked、consumed、过期、非法时间记录及当前账户关闭一致拒绝；异步读账户后再次检查当前时钟和当前 session 状态，不能使用等待前的时间接受已到期会话。
7. options/config/请求字段严格白名单、类型与长度，TTL/清理/尝试次数有有限上限；clock 返回非有限数拒绝。避免 getter 执行与未知字段静默忽略。所有账户读取、取消/更新/创建/审计失败映射稳定无秘密错误，不透出 driver 原文。cookie 开发例外仅明确允许的回环地址，配置复制后不受外部修改影响。
8. `src/server/auth/session/REPOSITORY-CONTRACT.md` 当前包含 `tests/` 字面引用，导致第三轮安全回归测试失败。移动文档至 docs/issues 或改成不含测试路径的生产契约文档；不可放宽第三轮安全测试来通过。

## 完成标准

针对以上实际失败和竞态新增有意义的测试，session/login-flow 全套自然退出；既有 109 项 provider 测试不回归。只在本包稳定且其他代理无并发红态时执行全套 unit。文档注明这仍是基础模块，生产三种 Store 与服务集成未完成，不得声称 G3 完成。不得交付仅部分修复。
