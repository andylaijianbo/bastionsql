# 第十三轮：PostgreSQL Store 数据约束与故障边界

2026-10-04，独立模块仍实现中。主代理对真实 PostgreSQL 16.14 建立隔离 schema，运行当前 migrations、查询 information_schema.table_constraints：14 个 PRIMARY KEY、33 个 CHECK（含 NOT NULL），没有 FOREIGN KEY。随后 store.credentials.create({consumerId:"missing-consumer",tokenHash:"orphan-hash",name:"orphan"}) 成功。

## P01 [P1] 引用约束不能只靠上层服务

review-02 明确要求身份/引用/去重字段的真实约束。补 credentials.consumer_id→consumers.id、bindings.consumer_id→consumers.id、bindings.api_id→apis.id、author_tokens.account_id→accounts.id、candidates.api_id→apis.id、approvals.candidate_id→candidates.id，以及可安全建立的release/activation引用。历史保留不使用级联删除；需要保留不再存在对象的历史字段明确理由与契约，不强行对任意历史/外部actor建FK。事务导入的有序/延迟校验方式与review-09协调。

直接SQL及Store均测试孤儿引用拒绝、错误映射、不出现部分对象。合法生命周期继续通过。若旧fixture孤儿是为了测试，要修合法fixture或明确用于invalid测试，不能关闭约束。

## P02 [P1] 迁移记录完整性

runner 当前只比较最大version及已知name，缺失低版本记录会被忽略。例如已知versions[1,2]、数据库只含2时被当完成。拒绝缺号、未知旧version、重复/非法migration descriptor、codeVersion与registry不一致。可选记录迁移checksum，最少不要称“不可修改”但只验证name而非实现；ADR写清实际边界。未知未来version继续拒绝，有序升级/失败事务都真实测试。

## P03 [P1] 连接失败、关闭与后台检查

src/server/store/postgres.js 当前Pool无 error 监听，idle连接后台断开可能成为未处理异常；probeInterval每5秒可重叠，connect默认无超时，init/close失败可能无界等待。

补有界connect/query、单次probe不重叠、Pool后台error转为ready失败并脱敏记录/状态而非进程崩溃。close与pendinginit/transaction明确行为，closed后拒绝新操作，包括withSerializedTransaction路径，重复close安全，仍等待中的任务在明确期限内完成或失败。异步事务上下文结束前后的连接不可被漂浮promise误用。不得声称所有故障关闭通过而仅测试正常close。

PG远端暂不可用、idle连接terminate、init失败、close之前ready、closed后transaction、probe故障恢复、poolmax预算，用真实实例+必要可控失败注入测试。避免杀外部实例，所有断连接限定本测试schema/application_name拥有的连接。

## 范围与交付

DeepSeek G1模块代理负责postgres.js、migrations、其独立合同/PG tests与ADR，其他文件不改。先记录失败测试再修改；当前未正式发布的migration可修订，但写明此基线尚未部署，未来上线后只追加版本。主代理后续运行独立模块测试，不提前计为G1通过。
