# Review176实施证据：真实SQL取消与准确TLS工具

## 范围与结论

单一DeepSeek V4.1 Flash实施，未另spawn。只改原176允许范围：`scripts/lib/pg-backup-tools.js`、`scripts/store-tools/**`、`tests/pg-backup-tools/**`、`tests/store-tools/**`、`tests/store-tools-tls/**`。main迁移测试、`tests/store-transfer-integration/**`、接受157fixture、生产、共享PG helpers/harness、runner/package/locks/CI未触碰（mtime仍为21:24前）。无global install、无commit/push/deploy。

## 174实际失败根因（自己probe实测，不是猜测）

日志`.cache/review/probe-176-channel-plan.log`（自有新隔离PG）：pg_proc持ACCESS EXCLUSIVE时，

| 步骤 | 实际结果 |
|---|---|
| 新parse的`SELECT pg_backend_pid()` | 阻塞（因此锁只在真实identity查询后取） |
| 只`PREPARE`、锁后首次`EXECUTE`取消/观察 | 阻塞（PostgreSQL在首次EXECUTE才规划，规划要读catalog） |
| 锁前`EXPLAIN EXECUTE`+`EXECUTE`预热（参数0） | 0–1ms |
| 锁后`EXECUTE`已预热观察(真实pid) | 1ms，返回1行(active) |
| 锁后`EXECUTE`已预热取消(真实pid) | 1ms，返回true；原counts真实`57014 canceling statement due to user request` |

即：SQL`PREPARE`本身不够，必须在锁前把计划真正建成并缓存——这与root174“命名查询锁前真实执行并预热”的机制一致，只是改用SQL层PREPARE/EXECUTE实现。预热参数恒为`0`，不指向任何backend（`pg_cancel_backend(0)`实际返回false），取消只针对自己真实正pid。

## 实现要点

1. `openCancellationChannel`：连接第二条自有连接（同TLS策略、同预算），PREPARE+预热取消与观察语句；连接→PREPARE→预热每一步都取同一operation deadline、检查同一shouldCancel，半开Client在任何准备失败时都会由调用方关闭，不再回退默认预算、不再clamp到1ms、耗尽即严格失败。
2. `cancelOwnBackend(channel,pid,left)`：只EXECUTE已预热语句，pid必须是自己的正整数；再以`pg_stat_activity`确认该backend不再active，全程同一剩余关闭grace。
3. `assertEmptyTarget`：成功与失败两条路径都用同一个单调关闭deadline；顺序为停止自己backend→确认原语句promise真实settle→end取消通道→end主连接；取消、settle、两个连接end的每个失败都附到主错误（`cancelFailure`/`statementSettlementFailure`/`cancelEndFailure`/`endFailure`）；移除原`Math.max(50,…)`补时；`statement_timeout`改为整数。
4. TLS：`verify-ca`与`require+显式CA`改为链校验（`rejectUnauthorized:true`且仍装载CA，只关闭libpq本就不做的hostname检查），`verify-full`保留链+hostname；未退到`rejectUnauthorized:false`。
5. `dumpDatabase`收尾：清理失败不再空catch——归属未确认则不删、错误可见；已发布dump的临时目录清理失败时保留dump并标记`cleanupUnconfirmed`（不再静默全成功）；主失败保留身份并附全部清理失败；reservation释放失败也可见。CLI输出`STORE_TOOL_CLEANUP_FAILED`+`cleanupFailed`+`published`。
6. 私有TLS fixture：用户名/密码/库名从`instance.url`解析（不再用不存在的`instance.password`）；TLS握手证据改读harness真实保留的`instance.logLines`（其`onLog`不被共享harness转发）；verify-ca用例改为backup+restore真实exit0并读回真实行；新增verify-full-IP与wrongCA的restore负向（无半恢复）；用户对象计数纳入函数/枚举/扩展/非默认schema；证书断言客观点出serverAuth且无clientAuth。

## 固定源（SHA256）

| 文件 | SHA256 |
|---|---|
| scripts/lib/pg-backup-tools.js | BA4CEC6233C13B6D54A07760CE4B01DA22D002731016EE530F47ED3954139BEF |
| scripts/store-tools/lib/commands.js | 6BAED930DD2A0F8E431E0F91ADBAD82D9FD72D29B066CA16EC68F0D71A95EC9B |
| scripts/store-tools/lib/support.js | D51331DBC526CEFC2C5281F836E9867206A87A1F2D9D8384364956B7B56F5BAF |
| scripts/store-tools/store-tools.js | 1851A08DD43833469CD7FE2C2AB29FD34FE9D208FA01095CCEA4E0A7C8DBCABA |
| tests/pg-backup-tools/pg-backup-tools.test.js | 831D1FA87C3A18ADFDA44022D2E13E8057142FB7FE4E6D24EF3FE1708B252381 |
| tests/store-tools/store-tools-negatives.test.js | EAC34154A3E0FD6923CC4F1E7E06974419039903ABE21F3389EDE361226E8CFF |
| tests/store-tools/helpers/cleanup-fault-inject.js | FD9E52F0B80816A1ADC3D5061F90795B2332DBAB8FC9415D62AB9878E8D9DF19 |
| tests/store-tools-tls/helpers/tls-pg.js | 18AEE94E89990BE870315CE4DA67F4DBA78B08C1C88F2BD16CE09CAD1D468D3F |
| tests/store-tools-tls/pg-tls-tools.test.js | 87F5187C02A5D84084744CC38EDDC9B49A53424714C4868620A4EF15CD64EA8C |

## 真实运行（源固定后）

| 命令 | 日志 | 结果 | 时长 | 退出 |
|---|---|---|---|---|
| `node scripts/run-pg-tests.js --embedded --test-name-pattern="an in-flight emptiness\|a cancellation that arrives" tests/pg-backup-tools/pg-backup-tools.test.js` | .cache/review/deepseek-176-inflight-cancel-final.log | 2 tests / 2 pass / 0 fail / 0 cancel / 0 skip | 31277.6687ms | 自然0 |
| `node scripts/run-pg-tests.js --embedded tests/pg-backup-tools/pg-backup-tools.test.js` | .cache/review/deepseek-176-pg-backup-tools-package.log | 31 tests / 31 pass / 0 fail | 52506.3127ms | 自然0 |
| `node --test tests/store-tools-tls/pg-tls-tools.test.js` | .cache/review/deepseek-176-tls-package.log | 5 tests / 5 pass / 0 fail | 47822.0864ms | 自然0 |
| `node scripts/run-pg-tests.js --embedded tests/store-tools/store-tools-negatives.test.js` | .cache/review/deepseek-176-store-tools-negatives.log | 14 tests / 14 pass / 0 fail | 34999.835ms | 自然0 |

四个自有embedded PG均“stopped and temporary data removed”，无postgres.exe残留。中间过程日志单独保留：`.cache/review/deepseek-176-inflight-cancel-warmed.log`（预热后2/2，31980.4304ms）、`.cache/review/probe-176-tlslog.log`。历史失败事实：174日志2/2 fail、32201.398ms（root已记入MD178）；本次中间TLS整包一次为3/5（证书EKU断言写法错误+握手证据取自未被转发的onLog），原因已在源码修复后由最终5/5取代；该中间日志被最终日志同名覆盖，失败原因以本MD记录。

未运行：全unit、defaultPG全枚举、UI、main迁移整包（按176/178要求不重复、未获冻结通知）。

## 未声称完成

真实deadline/取消、TLS公共正负路径、backup清理错误可见均已按上表实际通过。完整Store恢复、main迁移、G1未验收；简化表或私有5项不作为正式迁移通过。需root独立复审/实际验证后再决定main整包。

本次自有资源仅4个probe临时目录（已确认绝对路径在系统temp内、无进程占用后删除），旧审批拒绝目录与未知Node/PG未触碰。
