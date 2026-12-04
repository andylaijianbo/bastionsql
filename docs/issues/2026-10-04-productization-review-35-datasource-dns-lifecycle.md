# Review 35：R05 地址校验与连接生命周期复审

范围：Phase 0 R05。实现人仍为 DeepSeek V4.1 Flash，主代理只审查与验证。尚未通过，不能据此进入 G1 的共享服务改造。

## 已复现的问题

1. `net.js` 只识别点分 IPv4 尾部的映射 IPv6。主代理直接调用证明 `::ffff:a9fe:a9fe`、`0:0:0:0:0:ffff:a9fe:a9fe` 被判为 public 且放行；两者实际都是 metadata 地址 169.254.169.254。`::ffff:7f00:1` 也被判为 public。必须按完整 128 位地址规范化所有合法压缩、展开、点分和十六进制写法；metadata/link-local/unspecified 无条件拒绝，解析器返回的非法地址也必须拒绝。不得靠增加少数正则样例修补。
2. register/update 把解析后的 IP 存为 connection.host，丢失原域名。后续 resolvePinned 看到字面 IP 不再查 DNS，无法满足每次执行重新校验。同时 testConnection 对 pinned IP 再次进行原始主机白名单校验，仅白名单域名的正常配置会失败。持久化原始规范化连接信息，IP 固定只用于本次实际连接；证书名称保留原域名。每次调用重新解析，解析目标改变使旧连接池退出，解析结果被拒绝时不能继续使用旧池。
3. DNS await 没有期限；pool.connect 排队没有期限；查询只靠服务器 statement_timeout，对已握手但不再响应的连接无效，testConnection SELECT 1 更无期限。全部阶段应有客户端截止时间，超时销毁不确定连接，迟到 checkout 必须释放。不要将超时 Promise 与仍运行的连接任务分离后宣称资源已释放。
4. 替换连接池时 old.pool.end 的结果被忽略并丢失引用；close 的 5 秒 race 返回成功但没有清除占用连接，也没有 closed 状态，关闭后仍可创建池。必须跟踪本模块持有的池与租约、退役池和临时测试池；关闭阻止新任务，处理中任务、迟到任务和超时清理均需有确定归属。关闭无法完成必须返回稳定错误并可重试，不能假成功。加 idle error 监听，不能有无人处理的 error。参考 review 28/33 的资源归属原则，但不可编辑 PG store 文件或访问其私有字段。
5. testConnection 仍 console.error 原始 err.message 和目标地址。日志只能包含稳定类别/阶段/代码，禁止原始驱动错误、连接 URL、密码、SQL 和参数；用敏感标记构造错误验证。
6. TLS 值只拒绝精确 false；0、空串、null、错误 rejectUnauthorized 类型及 URL sslmode=disable/ssl=false 行为不一致。制定严格类型和 URL 参数规则，协议只允许 postgres/postgresql，拒绝未知/重复/冲突参数与禁用证书验证。不要擅自要求全部内网数据库启用 TLS；保持已经批准的安全策略与真实 PG 测试可用，在启用 TLS 时不能关闭证书验证。

## 实现范围

仅修改已有 core 授权文件中的 datasource 模块、其必要新 helper 和相关测试。只允许 `tests/integration/pg-datasource-security.test.js` 这一 core 所有的集成文件。不得修改 package、PG store/迁移/契约/测试 harness、cluster、auth providers、governance 和前端。

本轮优先完成以上 R05 的完整闭环，再执行 review 24 的 A06/O4 和 R07 后续条目。SQL 单语句校验宜在连接前进行，保留已通过的 D01/D02 行数边界和只读行为。

## 完成标准

- 所有 IPv4-mapped IPv6 写法同分类，metadata 即使显式白名单或开发模式也被拒绝；非法 resolver 返回值不放行。
- 真实 PG：仅域名白名单即可 register/test/execute 成功，存储原域名；可控解析器改变地址后重新解析并切换池，坏地址即使旧池健康也拒绝，TLS 原域名校验不丢失。
- DNS、checkout、网络黑洞、BEGIN/SET/SELECT/COMMIT/ROLLBACK/testConnection 各阶段截止时间；迟到结果释放，关闭期间/后禁止新池，退役池和测试池清理，确实自然退出。空池 close 时间断言不算资源证据。
- 日志敏感标记为零，严格连接/TLS 类型正负用例覆盖。保留真实 PG D01/D02 五项绿色结果。
- 向 reviewer 回报准确文件、实际命令和结果，以及未覆盖部分；不把 pure helper 测试称为实际连接集成证明。

## 本轮已独立验证的其他结果

PG store 与三种存储共同契约：83/83 通过，自然退出，review 33 的启动关闭及回调错误身份问题已修复。D01/D02 实际 PostgreSQL 查询：5/5 通过，自然退出。这两项只证明相应独立模块，不代表 G0/G1 阶段全部完成。

## 后续 R07 的明确设置字段

工作台代理确认 `/manage/settings` 当前只返回密钥环境变量名，没有已配置布尔。属于 review01 R07 的既有要求，core 在 R05 验收后与 R07 一起增加 `secrets.secretKeyConfigured`、`secrets.paramHashKeyConfigured`，根据实际已解析生效密钥判断，不暴露值/长度/摘要，不采用后来变化的 process.env 冒充启动生效值。测试已配置、缺少开发密钥、安全访问与秘密零输出。UI 代理只负责读取字段；不是新的用户决策。
