# Review 141 证据：135 身份竞争的剩余失败路径收尾

**日期**：2026-10-06　**Node**：v22.22.1　**PostgreSQL**：16.14（`scripts/run-pg-tests.js --embedded` 真实 embedded 集群）

**范围**：仅改 135 新增的 `tests/integration/pg-identity-races.test.js`、`tests/integration/helpers/identity-race-preload.js` 与本证据 MD。生产源码、既有 129/126/106 测试、共用 PG helper/harness/runner、`package.json`/`package-lock.json`、其他代理 107 文件全部未改。**不声称 G1 通过。**

## 固定文件（冻结基准）

| 文件 | SHA256 |
|---|---|
| `tests/integration/pg-identity-races.test.js` | `38DDFAB6860D6B1801929F559A69134F50E3B196A9CA93F99A87977D3E30BD4C` |
| `tests/integration/helpers/identity-race-preload.js` | `D2DC7D9BC874038392F7B0D4E60A0D8D0DFE585027B2B0AB0CEAE2ED46A55EEA` |

生产文件哈希未随本任务变化（本任务未写入 `src/`）。

## 四项缺口与修订

1. **负向 finally 未确认 close 就删目录**：改为严格 `handle.hasClosed` 为真才删除自建 gate 目录；否则保留目录、记录 `gate dir ... not confirmed` 失败，不假装关闭已完成。
2. **`notClosed` 非空跳过父 adminPool.end**：CLI race 收尾拆成两段。未确认 child 关闭时保留 gate 目录与 schema，但父进程自己的 `adminPool` 在任何路径都用有界 `endBounded` 关闭，不让别人 child 的未确认关闭泄漏本进程连接。
3. **preload gate 超时 `process.exit(42)`**：改为抛真实 `Error`（`code=DATAAPI_RACE_GATE_TIMEOUT`），不再伪造资源完成；实际 CLI 失败路径随 `controller.shutdown()` 执行 `serverInstance.close()`，真正走 106 初始化失败关闭。preload 额外写 `*.close.called` 标记，供测试证明该关闭真实发生。
4. **顶层 test.timeout 被放大**：CLI race 恢复 review-135 原有 `180000`，不再靠放大外层造绿。

## 预算说明

- 未新增或放宽被测资源的预算。`STORE_CLOSE_BUDGET_MS = 45000` 与 140 一致，套在既有 Store close 内限（embedded 默认 `closeTimeoutMs` 40s）之外，属于测试自身硬上限。
- admin pool 使用真实 server 超时：`statement_timeout=15000`、`lock_timeout=5000`、`idle_in_transaction_session_timeout=15000`、`connectionTimeoutMillis=15000`；`ADMIN_SQL_DEADLINE_MS=20000` 只作 margin，`ADMIN_END_BUDGET_MS=15000` 约束 `pool.end()`。
- 新增 gate 失败门槛用的 `GATE_FAILURE_BUDGET_MS = 1500` 只是让该门槛约 1.5s 内失败，不是放宽；child 仍真实命中 gate 并真实失败。

## 新增真实短 gate 失败覆盖

`a real CLI whose gate is never released fails through the CLI failure path and closes its store`：

- 启动一个真实 `node src/cli/bin.js server bootstrap` child，gate 永不释放，`DATAAPI_RACE_GATE_MS=1500`。
- 断言：`gatefail.ready` 存在、`gatefail.gate-timeout` 存在、`gatefail.entered` 不存在（未进入真实 bootstrap）；child 非零退出、`signal=null` 自然关闭；`gatefail.close.called` 存在（真实走 106 失败关闭）；输出无 `dpat_`、无连接 URL、无密码。
- DB 断言：`accounts=0`、`author_tokens=0`、`account.bootstrap` 审计 `=0`。
- 目录仅在真实 close 确认后删除；`adminPool` 在所有路径有界关闭。

## 命令与结果

| 命令 | 结果 | 自然退出/清理 |
|---|---|---|
| `node scripts/run-pg-tests.js --embedded tests/integration/pg-identity-races.test.js` | **5/5 pass, 0 fail, 0 skip**，4506.03 ms | embedded PG `stopped and temporary data removed`；自有 schema 全 drop、admin pool end、gate 目录删除；日志 `.cache/review/deepseek-141-identity-races-final.log` |

```text
ok 1 - two real CLI bootstraps racing on an empty schema create exactly one initial admin            1103.91 ms
ok 2 - two independent stores racing to demote the last two admins demote exactly one               484.37 ms
ok 3 - two independent stores racing to disable the last two admins disable exactly one             456.38 ms
ok 4 - a real child that cannot spawn records error and close as separate, ordered events             6.33 ms
ok 5 - a real CLI whose gate is never released fails through the CLI failure path and closes its store 2208.05 ms
# tests 5  # pass 5  # fail 0
```

## 保留的旧日志与失败历史（未覆盖）

- `.cache/review/root-140-identity-races.log`：root 独立 4/4（2295.97 ms）正常路径基线。
- `.cache/review/deepseek-140-identity-races-frozen.log`：140 冻结 4/4。
- `.cache/review/deepseek-138-identity-races-run1.log`：138 首版 3/4。
- `.cache/review/deepseek-140-identity-races-final1.log`：140 首跑 3/4（对象引用严格相等）。
- `.cache/review/deepseek-140-identity-races-final2.log`：140 修正后 4/4。
- `.cache/review/deepseek-135-identity-races.log`：135 原始 3/3 基线。

旧 4/4 与失败历史均保留，本文件新增 `.cache/review/deepseek-141-identity-races-final.log`（5/5），不覆盖任何旧日志。

## 边界

- 只改 135 新增测试/preload/证据；生产未改，未新增身份功能、未集成 G3、未接 107 迁移。
- 未跑 unit / 默认 PG / UI 重复；旧 4/4 及失败历史保留；G1 未阶段通过。
