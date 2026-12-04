# Review150：107正式迁移业务fixture独立准备（无共享写文件）

## 依据与完成标准

143要求SQLite迁移完整业务关系和迁移后新服务真实调用。当前107同时处理CLI/145helper，正式transfer测试仍待调整。将可独立制作的正式service fixture拆给第二位DeepSeek；不是降低要求或提前验收G1，整合测试仍必须证明迁移/恢复后调用。

完成标准：真实SQLite正式源通过服务合法方法构造发布/审批/consumer/dapi凭据/binding/账号/审计，业务数据源用当前隔离真实PG中的自有测试表；全部13集合有完整可检验数据，两种历史均>100且无伪造业务成功。返回可重复使用的definition、消费凭据仅内存、源snapshot及安全预期结果，不能在日志/文件保存raw token或URL密码。fixture能用同一规范准备PG正式备份源，未必要强行同一个接口覆盖两种后端，清晰函数即可。

## 文件所有权

新且仅 `tests/store-transfer-fixture/` 目录（implementation helper + 必要真实PG专用验证），本包证据。原107全部 scripts/store-tools、tests/store-tools、pg-store-transfer.test.js、pg-backup-tools/helper原tests仍由107拥有，本代理不能写它们。全部生产、135/146、公共runner/PGhelper、package/lock/CI冻结。

新增helper提供创建真实SQLite源/PG正式源、标准化全13集合内容比较（仅明确重加密ciphertext字段允许不同且真实解密内容核验）、关闭自有资源的明确函数。接口和返回字段在证据说明供107之后引入；当前不要修改107主测试，也不能宣称迁移已经成功。

## 要求

- 真实服务按既有API发布流程构造所有对象，业务PG表由当前random schema保护，只有自建资源才删除；不同来源Store是否借用清晰，关闭先server后Store/SQL，所有失败主要错误与清理错误保留，不空catch。
- SQLite源为实际WAL模式且保持连接，正式业务数据源URL/密钥只从测试env读取，不硬编码外部db.internal。source/target key由调用者传入；consumer token不序列化进snapshot，snapshot只有hash，源服务真实HTTP调用一次确认fixture本身合法。
- 13集合不靠数量证明内容，保留ID/timestamp/approval/release/hash/credential摘要/完整audit与invocation；可受控写历史补足>100，但不能用该历史替代真实业务调用证明。
- 字段权限/角色/团队授权按现有规则，不放宽生产校验。新增专用验证只验证fixture合法与规范比较能检出不同内容，不模拟正式migrate/restore成功。
- 接口稳定后定向真实PG专用一次，新日志保留，冻结交root与107使用；不跑完整unit/defaultPG/UI，不下载工具/改系统配置。

## 状态

先写MD，交已结束146同一DeepSeek作为无共享文件独立准备。107收到目录所有权通知，不在此新目录写文件。root随后验收fixture并交107引入主transfer测试，143全部要求仍保留；G2正式128不提前派。
