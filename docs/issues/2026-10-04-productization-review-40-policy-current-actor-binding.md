# Review 40：独立审批策略的身份与对象绑定

DeepSeek policy 代理权限保持 review29：仅 governance、新测试/fixtures 和 ADR0031，不编辑 shared 风险/发布/存储/配置。

## 主代理验证

`node --test --test-reporter=spec tests/server/governance-*.test.js`：38/38通过、0跳过、自然退出。绿色用例仍漏如下重要边界，独立模块尚未验收。

主代理创建需要 R2 审批的 candidate c1/t1/prod，并提供 candidateId='other'、没有环境/team、历史role=reviewer的审批。`verifyApprovals` 在不提供 actorDirectory 时返回 satisfied=true；提供当前 actorDirectory 的 reviewer 但缺 team 仍返回 true。不能允许未知当前身份/团队或另一候选审批计数。

## 修复要求

1. 删除 current actor 查询缺失时退回历史 approval.roles/role/team/status 的授权路径。激活校验必须使用可信当前 actorDirectory，缺目录或查无账号、状态未知/非active、角色缺失时拒绝该审批。即使当前actor缺字段也不能从旧审批补值。同步纯模块不接受 Promise 当 actor，调用方须先取得受控快照；测试异步resolver/无目录/删账号/删角色/缺状态。
2. 对 team 范围，非 platform-admin 必须显式同 team。api-admin 仅自己的 team，不能作为跨团队豁免；platform-admin 的全局豁免依实际当前role。缺候选team或缺reviewerteam拒绝同团队审批，不接受null等价。
3. 严格绑定 approval.candidateId/candidate.id、environment（不可缺）、policyHash、definitionHash 和 baseReleaseNo。缺必要candidate hash/proposer/id等不能跳过检查使满足审批。activeRelease/候选的environment需与本次环境一致；另一个API/候选即使内容hash相同也不可借用审批。proposer缺失不能绕过自审。初始发布无base与已有发布缺base分开定义。
4. 缺 decision 不能默认approve；只认明确approve。增加缺reviewer空id、缺decision、同hash跨候选/跨环境、已撤销权限、API管理员跨team反向用例，并保留正确当前身份的正向场景。
5. policy规范不能削弱既有安全角色要求：R4/R5 的 platform-admin 审批不可改为developer-owner，R2/R3的既有审批权限亦按当前最小边界保持，额外企业规则只能增加审批；人数和环境不会让内建安全审批失效。政策版本可配置不等于允许降低安全底线。
6. impact输出使用candidate api.limits/consumer/binding中的值时只能明确白名单标量，不能返回输入原对象后deepFreeze把caller的对象冻结，且不能夹带额外password/secret/options。已有“不变”测试应包括nested limits对象isFrozen和未知敏感键；按正值/类型输出真实已定义限制。缺binding环境不得默认视为任意环境，旧默认prod由将来迁移统一承担。

完成后全部测试通过并提供具体命令/数量；本轮只独立模块，不代表 G4 多环境与发布接入已完成。

## 补修后主代理验证

`node --test --test-reporter=spec tests/server/governance-*.test.js`：49/49通过，0跳过，自然退出，约0.66s。源码确认已移除历史授权fallback、限定platform-admin全局豁免、增加candidate/环境/base/hash/decision/current actor校验、保留内建角色底线和limits独立白名单拷贝。本轮独立模块通过；接入既有发布服务及真实存储事务仍待G4后续。

`npm run test:unit`主代理本次441/441通过、0跳过、自然退出，15.44s。这个时间点G0的网络故障/关闭资源补修、A06/R07与UI仍未全部完成，不能用全单位绿色代替阶段验收。
