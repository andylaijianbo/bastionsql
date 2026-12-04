# 第二十一轮：重复提交也必须先检查所属团队

2026-10-04，主代理在 A01 修改后的代码上独立复现。

## A04 [P1] propose 的重复提交分支先返回，跳过资源权限

复现：team-b 的 developer-owner 为 `scope-api` 提交合法定义；team-a 的 developer-owner 用相同 apiId 与定义再调用 publication.propose。实际得到 `crossTeamReturned:true,isIdempotent:true`，返回了 team-b 的同一个 candidate。

原因：事务内先 findOpenByHash 并 return，随后才 get API / requireResourceScope。第十七轮已验证的不同定义跨团队拒绝不能覆盖此分支。

修复要求：事务内先读取当前 API 并执行同一资源权限检查，再允许重复提交返回。不能通过换 proposer、actor 参数或请求顺序跳过。保留同团队重复提交只创建一次的语义、首次同名 API 两团队竞态检查；失败不新增 candidate/审计，不返回他队候选内容。

验收：memory/sqlite 直接服务测试，以及 HTTP 管理提交同定义的跨团队路径；后续 PG 共用授权测试必须包含此项。已有单团队并发重复提交测试仍通过。只由原 core DeepSeek 修改 publication/授权测试和必要 HTTP 测试，不改 PG/cluster/harness。

## 独立复测补充

主代理此前运行 authorization.test.js：11/11 通过、0跳过，证明 A01/A03 和 MCP 无效凭据的现有测试通过；A04 是新增未覆盖的分支，不能据此前结果声称所有权限路径已完成。
