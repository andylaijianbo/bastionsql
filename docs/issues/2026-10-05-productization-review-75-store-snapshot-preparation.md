# Review 75：三种Store完整快照预备包

root备份工具review70真实PG15/15通过、自然退出；仍只简化表。G0还在73/74验收，不启动review09正式配置/CLI接入。按Goal允许无依赖独立预备能力，本包准备review09的完整快照。

## 文件所有权调整

DeepSeek V4.1 Flash独占`src/server/store/index.js`中memory实现与新增snapshot接口、`sqlite.js`、`postgres.js`、新增`snapshot.js`、专用tests/store-snapshot及tests/integration/pg-store-snapshot.test.js、issues证据。root已独立验收既有Store合同与PG56。G0后续仅kernel/执行/发布/配置/HTTP/CLI，暂不改这些Store文件。禁止修改config/server factory/CLI/HTTP/crypto/migrations/package/备份工具/cluster/auth；不能顺手导出正式默认Postgres或切换启动。

## 接口与完成标准

1. `exportSnapshot(options)/importSnapshot(snapshot,options)`与明确snapshotVersion/完整collection白名单：apis、candidates、approvals、releases、activations、consumers、credentials、bindings、invocations、datasources、accounts、authorTokens、auditEvents。保留全部ID、时间、摘要、审批/发布历史、引用及原加密连接，不能调用只返回100条的list当完整快照。快照不含明文连接/密码/token/参数，不打印stdout。
2. 三backend一致的逻辑格式、严格字段/版本/引用/唯一约束与有界安全快照。未知collection/version/畸形对象/accessor/循环/大数组/预算非法拒绝；SQL表名只固定白名单，不能来自输入。配置记录/字节/批次/总期限预算，超过拒绝而非截断；大历史有确定性超过100条完整证明。
3. 导出保持一致时点（memory事务快照、SQLite读事务、PG repeatable read read-only transaction），不能逐表读取不同状态。PG有界批次与同连接，连接/锁/语句/close总期限及只读边界准确；不把整个DB先无限SELECT后限制JSON。
4. 导入默认仅空目标，所有对象同一次事务提交或全撤回。验证错误/末尾异常/重复/错密钥都无半导入，不删除既有数据；并发两import至同目标最多一成功，不只进程内锁。不可变release/audit历史普通路径仍不可改。拒绝绕过empty条件。
5. 用目标实例crypto校验密文可解后保留原密文或明确source/target provider重加密契约，错key不当空连接；不同key未经明确重加密参数拒绝。现crypto只读复用，不改全局env。
6. 新增独立只读SQLite导出helper（可在snapshot.js或新snapshot-sqlite.js）：以DatabaseSync readOnly打开，检查已有schema但不升级/写WAL/改原库；原文件与辅助文件hash不变。输出文件/CLI接入仍review09，当前只返回受控内部对象给后续集成。

## 验收

memory/sqlite/PG共同snapshot合同、跨backend保留数据一致、每collection含实际数据、audit/invocation>100、reference/重复/非法collection/missingkey失败无残留、并发import、源导出期间写入不混合、只读SQLite源hash不变、真实PG自然退出。保持原Store合同/PG56与现有unit针对性，不改正在TDD的他方tests。

root独立验收预备包后，G0完整通过才派review09正式服务/迁移/备份CLI集成；不把本包通过称G1完成。实际官方备份工具可用，但本包无需再跑15项工具重复检查。
