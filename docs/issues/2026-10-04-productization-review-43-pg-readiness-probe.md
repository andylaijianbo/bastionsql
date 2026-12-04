# Review 43：G1 接入前修复 readiness 查询旁路

独立 PG store 83/83真实与契约验证通过，但最后 `store.readSchemaVersion` -> `probeVersion` 仍直接 `pool.connect()`，随后直接 `readSchemaVersion(client,schema)`，绕过已实现的checkout/lease/boundedQuery与closed守卫。readiness未来接入会因排队/握手后黑洞永不返回，也会在close后重新获取连接。不能以其它仓储查询的deadline测试证明这个公开接口同样有界。

派发时机：原G1代理当前只有review38 MySQL harness权限，本文件暂待其包结束后、G1集成review09前派发；不得当前并行修改PG文件。

实现要求：ready promise与migration状态明确；probe经本store的有界checkout和bounded query执行实际版本查询，不能返回缓存版本，关闭期间/后拒绝；latecheckout释放、网络超时稳定category、无原始driver文字。可复用readSchemaVersion通过受控query wrapper，避免直接暴露client。补真实PG版本变化/未来版本、池队列、真实握手后probe黑洞和close竞态测试，原83项仍通过且自然退出。root独立复验后才接服务readyz。
