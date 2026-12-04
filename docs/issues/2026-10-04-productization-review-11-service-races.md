# 第十一轮复审：直接服务调用的并发安全

日期：2026-10-04。基线：R01 实现后；主代理独立执行 transaction.test.js：20/20，无失败或跳过。

## S01 [P0] 发布检查在事务外，重复发布同一候选

主代理在 memory Store 直接调用 publication.activate，同一个 Ready candidate 用 Promise.allSettled 并发两次：两个调用均成功，releaseNo 1、2，activation 两条。正确结果只能一个成功，其余冲突，只有一个 release/activation/成功审计。HTTP 外层事务不能替代服务本身的安全。

具体位置：src/server/publication/index.js 的 propose、activate、rollback。activate 先读取 state/hash/approval/base/route，再进入事务，事务内仅重新读取 active 而未重查上述条件。propose 幂等检查、rollback 当前版本和风险检查也在事务外。

修订要求：将所有依赖可变状态的检查与写入放入同一 store.transaction。直接调用与 HTTP 共享相同边界。propose 并发同定义只生成一份候选，activate 同候选仅一个成功，不同 API 同路由并发仅一个成功；rollback 与 activate 交错不能用旧状态绕过检查。Stale 状态与审计必须明确：失败操作不留未审计写入；可以返回 stale 错误并不修改候选，或采用明确的已审计状态变更，但不得在事务外先改状态再抛错。若旧测试依赖标记 Stale，保持功能含义并调整可靠事务结果，不弱化检查。

发布序号必须取历史最大值+1，回滚后再次发布不得覆盖历史或重复编号；memory/sqlite release.create 应拒绝重复编号。此项与 review-09 G1 接入要求一致，可在本轮提前修复公共服务及 memory/sqlite，以便 PG 实现共享合同。

## S02 [P1] 单独服务的其他检查与修改边界

审查 identity/datasource 的检查是否也在事务外，例如重复账号、令牌吊销、绑定等；跨调用会发生并发覆盖或重复成功时写失败测试并修复。不要仅增加 HTTP 包裹来满足测试。

## S03 [P1] memory Store 仍保留调用方的嵌套对象引用

主代理复现：roles=["reviewer"]，await store.accounts.create({id:"alias",roles}) 后调用方 roles.push("platform-admin")；再次 store.accounts.get("alias") 返回 reviewer、platform-admin。修改未调用任何 Store 写接口、无事务或审计。读取副本虽已修，输入浅复制依然可修改已提交状态。

所有写入输入在存入 draft 前深复制，包含嵌套数组/对象、candidate/release定义、roles、binding.allowedFields、审计details等。不能只补 accounts。写入参数在排队期间的语义需明确，推荐 wrapper调用时就复制；用户提交后修改其对象不得改变最终持久化内容。加入输入/返回值都不改变Store状态的合同测试；SQLite/PG采用序列化边界验证同义。

复审新clone.js：deepClone(JSON.parse('{"__proto__":{"forged":true}}')) 丢失自己的 __proto__ 字段，产生 inherited forged=true。主代理已实际复现。复制函数必须保留JSON自己的字段，禁止触发prototype setter；可安全定义own property或用经过验证的复制机制。加此回归及嵌套案例，不声称已复现人员越权（本例证明复制会改变数据语义）。

## S04 [P1] 首次提议的团队归属检查不能留在 HTTP 事务外

HTTP propose 在服务事务前检查 existingApi 并授权；两个团队同时对尚不存在的同 API id 提议时都可能通过“无已有API”判断。publication.propose 在事务中发现 existingApi 后保留ownerTeam，却没有重新判断当前actor团队，造成第二团队向第一团队API提议。把权属授权纳入服务事务，与 review-01 R08 保持同一规则。actor必须由认证上下文传入，不信任请求JSON传入actor/roles/skipAudit。明确CLI/内部调用的信任边界，不因没有actor而对外提供无校验通道。加入两个不同团队首次抢同id的HTTP并发测试，恰好一个团队创建成功，另一团队不得产生候选或成功审计；同团队幂等仍通过。

## 实现与验收

- DeepSeek 修改上述生产服务、memory/sqlite 相关约束以及 tests/server/transaction.test.js、必要的现有测试；不触碰独立 PG Store/harness 文件。
- 首先写直接服务并发失败测试，记录修复前结果，再实现。
- memory 与 sqlite 同一套关键竞争测试；审计失败20项继续通过。主代理独立验收。
- 本轮后继续 review-01 的 R02、R03、R04、R05、R07、R08，仍以该文档具体要求为授权。R06 由另一个独立代理负责。
- 完成报告必须列出仍未处理项目，不能用已有201项通过宣称 G0 已完成。
