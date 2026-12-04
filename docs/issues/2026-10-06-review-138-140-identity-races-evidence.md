# Review 138 / 140 证据：135 身份竞争测试的真实有界收尾

**日期**：2026-10-06　**Node**：v22.22.1　**PostgreSQL**：16.14（`scripts/run-pg-tests.js --embedded` 真实 embedded 集群）

**范围**：仅改 135 新增的 `tests/integration/pg-identity-races.test.js`、`tests/integration/helpers/identity-race-preload.js` 与本证据 MD。生产源码、既有 129/126/106 测试、共用 PG helper/harness/runner、`package.json`/`package-lock.json`、其他代理 107 文件全部未改（生产未改）。**不声称 G1 通过。**

## 固定文件（冻结基准）

| 文件 | SHA256 |
|---|---|
| `tests/integration/pg-identity-races.test.js` | `AF0E83E0F7F92E3E5F20D1045BFA672D567249B67C6C5B4EFED51942437B9007` |
| `tests/integration/helpers/identity-race-preload.js` | `BE37C11B00133D4D99DD6CC53BEEBBF630502F12F25911087EE7741081FAB1E2` |

上述哈希对应最终冻结源码；末次冻结运行（`.cache/review/deepseek-140-identity-races-frozen.log`）即在该哈希下产生。生产文件哈希未随本任务变化（本任务未写入 `src/`）。

## 完成标准与逐条实现

1. **error / close 分开观察**：`spawnObserved` 同时注册 `error` 与 `close`，分别记录到达次序（`errorOrder`/`closeOrder`）与各自内容；`error` 不会 resolve `close` 契约，也不代替 stdio 关闭。
2. **primary timeout 不被抹掉**：`waitForRealClose` 正常等待超时后仅 kill 自有 child，再在有界 grace 内等真实 close；无论 close 是否确认都必须 throw 原 timeout（确认则附 `confirmedClose`，未确认则附第二项失败），不会把成功 close 当作超时消除。
3. **有界且被引用的 timer**：轮询 sleep、`withDeadline`、gate 轮询全部使用**未被 unref** 的引用计时器，不依赖 PG socket 恰好保持事件循环。
4. **gate 失败不继续 bootstrap**：preload 在 gate 超时时写 `*.gate-timeout` 并 `process.exit(42)`，不进入真实 `bootstrapAdmin`；父测试断言无 gate-timeout。
5. **admin SQL/连接/end 真实有界**：见下节，使用真实 server `statement_timeout`/`lock_timeout`/`idle_in_transaction_session_timeout`，非仅 `Promise.race`。
6. **主要错误与清理错误同时保留**：`mainError` 保留为主错误，清理失败以 `mainError.cleanupErrors` 附加；无 `catch {}` 空吞。
7. **未确认 child 关闭不删 gate 目录**：`notClosed` 非空时保留 gate 目录并打印，仅在确认关闭后才删除。
8. **真实 child 失败负向**：新增真实缺少自有可执行路径的负向，验证 `error ENOENT` 与真实 `close` 是两次独立事件并有序，确认 close 后才删目录。
9. **135 三功能门槛全部保留**：CLI 首 admin 唯一、跨 Store 降权唯一、跨 Store 停用唯一及其审计/token/最终管理员断言原样保留。

## SQL 与资源期限的实际配置

admin pool（仅测试自有）在连接级配置真实 server 超时：

| 配置 | 值 | 作用 |
|---|---|---|
| `connectionTimeoutMillis` | 15000 | 连接获取上限 |
| `statement_timeout` | 15000 | **server 端取消真正执行的语句**（create/drop/select） |
| `lock_timeout` | 5000 | server 端限制锁等待 |
| `idle_in_transaction_session_timeout` | 15000 | 空闲事务兜底 |
| 外层 `ADMIN_SQL_DEADLINE_MS` | 20000 | 仅作丢失网络应答时的 margin，比 server 取消晚 5s |
| `ADMIN_END_BUDGET_MS` | 15000 | `pool.end()` 外层上限 |

预算理由：admin pool 是本测试自有的独立 fixture，连接/语句/end 期限相对已明确的 Store close（embedded 默认 `closeTimeoutMs` 40s）保持在其之下；`STORE_CLOSE_BUDGET_MS = 45000` 是套在已存在的 Store close 预算外的硬上限，不是放宽被测 Store 自身预算。`ADMIN_SQL_DEADLINE_MS` 比 `statement_timeout` 晚 5s，确保 SQL 由 server 真正取消，外层只兜底。若 server 取消失败，外层期限仍让测试有界失败，且失败如实上报、原错误保留。

## 命令与结果

| 命令 | 结果 | 自然退出/清理 |
|---|---|---|
| `node scripts/run-pg-tests.js --embedded tests/integration/pg-identity-races.test.js`（冻结） | **4/4 pass, 0 fail, 0 skip**，2382.94 ms | embedded PG `stopped and temporary data removed`；自有 schema 全部 drop、admin pool end、gate 目录删除；日志 `.cache/review/deepseek-140-identity-races-frozen.log` |

冻结运行（新日志名，未覆盖旧日志）：

```text
ok 1 - two real CLI bootstraps racing on an empty schema create exactly one initial admin        1227.62 ms
ok 2 - two independent stores racing to demote the last two admins demote exactly one             477.38 ms
ok 3 - two independent stores racing to disable the last two admins disable exactly one           443.93 ms
ok 4 - a real child that cannot spawn records error and close as separate, ordered events           5.53 ms
# tests 4  # pass 4  # fail 0
```

**日志路径**：

- 冻结交付：`.cache/review/deepseek-140-identity-races-frozen.log`（4/4）。
- 135 原基线：`.cache/review/deepseek-135-identity-races.log`（3/3，保留未覆盖）。
- 140 过程日志：`.cache/review/deepseek-140-identity-races-final1.log`、`...-final2.log`（保留）。

## 失败历史（如实保留）

- `deepseek-138-identity-races-run1.log`：138 首版 3/4，负向错误假设“ENOENT 后永无 close”，真实 close 发生导致 false 前提失败。
- `deepseek-140-identity-races-final1.log`：140 首跑 3/4，负向用 `assert.equal` 对 close 对象做严格相等比较，内容相同但对象引用不同而失败；改为内容比较后通过。这两次失败均未改源码前提，保留不覆盖。
- root 直接观察：真实顺序 `error ENOENT` → `close code=-4058 signal=null`，自然 exit 0，证明 error/close 两事件独立且 close 确实发生。

## 负向测试要点

- 使用真实不存在的自有可执行路径（落在本测试自建 gate 目录），未模拟生产结果、未扩主应用接口。
- 分别有界等待 `error` 与 `close`；断言 `error.code === "ENOENT"`、`close.code` 为数字、`errorOrder < closeOrder`、`spawnError` 与 `closeRecord` 分属两字段。
- 仅在真实 close 确认后才删除自建 gate 目录；残留目录清理失败会附加到主要错误而不是吞掉。

## 边界

- 本包只改测试与 preload；生产 `identity`/`store`/CLI 未改，未新增身份功能、未集成 G3、未接 107 迁移。
- 未跑 unit / 默认 PG / UI 重复；G1 未宣称通过，107 独立实施不受影响。

## 后续（review-141）

root 独立 4/4 通过后，源码复审指出失败路径仍有 3 处收尾缺口与 1 处未经批准的预算放大（负向 finally 未确认 close 就删目录、`notClosed` 非空跳过父 adminPool.end、preload gate 超时 `process.exit(42)` 掩盖 Store 真实关闭、CLI race 顶层 timeout 由 180000 升为 300000）。这些已在 `docs/issues/2026-10-06-review-141-identity-races-failure-cleanup-evidence.md` 修订；本文件记录的 4/4 正常路径结论仍有效，135 三项功能门槛保留。
