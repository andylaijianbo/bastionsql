# Review198 实施证据：任务事务超时后的真实取消

日期 2026-10-13。实施者 DeepSeek V4.1 Flash（唯一），依据 review198 + review199 + review200。root 最终统一独立复核。

## 1. 缺陷与实际诊断

root 自有 embedded PG / 隔离 schema / 正式 Store（schema 5）：

- `.cache/review/root-197-task-fence-timeout-diagnostic.log`：taskTransaction timeoutMs=400，调用在 403.9342ms 返回预算错误、handler 未进入；但 650ms 观察时该确切自有 PID 仍 `active/Lock`，测试锁仍被自己持有，源码 hash 前后相同（7CB37A32…FF41）。
- `.cache/review/root-198-health-write-timeout-diagnostic.log`（review199）：health.record 400ms，INSERT `active/Lock`；650ms 函数仍未返回、PID 仍 active/Lock；测试解除自己的锁后 738.3538ms 才返回 deadline，原状态保持 unhealthy。health.js 83399B7E…2DBC、shared.js 6FB05F7B…784C 前后相同。

根因（两条同源）：

1. `boundedQuery` / `queryBounded` 只是**客户端**竞速。竞速到期后 `lease.release(true)` 会销毁 socket（`pg` 的 `Client.end()` 在有活动语句时走 `connection.stream.destroy()`），但 PostgreSQL 里那条卡在锁上的语句仍在跑；后端只在拿到锁或被服务端预算取消后才结束。
2. 服务端预算没有被任务化：Store 路径继承 pool 的普通 30 秒 `statement_timeout`；health 写入在 session 上固定 `SET statement_timeout = 10000`，且失败路径把 `ROLLBACK` 排在阻塞中的 INSERT **之后**再等完整普通预算。

## 2. 机制实证（先做实验，再改代码）

`.cache/review/probe-198-server-budget-rowlock.js`（SHA256 37498602CAA7EC50ABF88136D3D9798C1ADE7B75E259B8A24DFBD4AADAE2EC0F）对同一行锁做两例，日志 `.cache/review/probe-198-server-budget-rowlock.log`：

| 例 | 机制 | 结果 |
| --- | --- | --- |
| A（现行） | 客户端 400ms 竞速 + 销毁连接，服务端预算仍 30s | 客户端 410ms 返回；650ms 时 pid 17620 仍 `state=active, wait_event_type=Lock, wait_event=transactionid`，行仍存在；直到测试释放锁后该 backend 才结束（afterUnlock=0） |
| B（本包做法） | 同一 session 事务内 `set_config('statement_timeout','400',true)` | 470ms 由数据库自行取消，SQLSTATE `57014`「canceling statement due to statement timeout」，backend 行随即消失（stillExists=0） |

探针自收尾：`OWN_CLUSTER_STOPPED`、自然 exit 0；自有 embedded PG 16.14 停止。第一次探针运行因探针自身漏 `release()`（pool.end 等待）hang，已确认是探针问题并修正；两次挂起都由我自己终止并确认 `postgres` 进程数 0，未触碰任何未知进程。

## 3. 实现（授权范围内最小改动）

文件差异（`.cache/review/deepseek-198-file-delta.log`，基线 `.cache/review/root-198-before.json` 262 项）：**仅 2 个源文件变化 + 1 个新测试文件，无删除**。

| 文件 | before | after |
| --- | --- | --- |
| src/server/store/postgres.js | 7CB37A32AF8DA1EF615ED7DFFF164669F42AA855B8AF720722F555741535FF41 | 1C0243E4D9C324B6384A9D4FBD3541D96795624A00CC97EA928135A10FE00BF3 |
| src/server/cluster/health.js | 83399B7E2D57B9DB1B6504A09DD39D9DA5CD20D65CA774271FC5A23A0DB72DBC | 5821A37A8D102CEE5C9A0F57C412F62B1CE51B0FC011919A15C86BB9BD80F506 |
| tests/integration/pg-task-cancellation.test.js（新增） | — | 1227CBCE15AAAD1E1BF9ED3CD26DE15FFF8571C3870AC5EB8DCF55CD7AB0F128 |

Store（198）：

- 新增内部 `armStatementBudget(lease, budgetMs, phase, options)`：`SELECT set_config('statement_timeout', $1, true)`，即**事务局部**的服务端语句预算。
- `q()` 在任务事务上下文里每条语句先重新武装同一单调剩余预算，再走原有 `boundedQuery`。
- `withSerializedTransaction` 新增 `options.serverBudgetPlan`：串行化 advisory lock、body 每条语句、COMMIT 都先武装；服务端 `57014` 且绑定的是本任务 deadline 时，错误归一成本任务的预算错误。普通 `transaction()` 与快照导入不传 plan，行为不变（仍用 pool 自身 `statement_timeout`）。
- `taskTransaction` 传 `serverBudgetPlan: (phase) => phaseBudget(deadline, budgets.statementTimeout, phase)`：取「任务剩余」与「Store 自身语句预算」的较小值，既不延长 Store 自己的边界，也不放弃自己的总预算；并把收到的 `context.client` 换成受同一武装/预算约束的 `{ query }` 能力，body 拿不到裸驱动 client 绕过保护。
- `SET LOCAL` 由 COMMIT/ROLLBACK 自动还原，成功任务不会把短预算留在连接上。
- 取消收尾：客户端竞速到期时 `boundedQuery` 已销毁该 lease，catch 里的 `ROLLBACK` 随即因 lease 已释放而立刻退出，不会排在阻塞语句后面；真正需要 ROLLBACK 的分支仍受既有 `ROLLBACK_TIMEOUT_MS`（5000ms）与 `allowWhenClosed` 约束。关闭路径维持原顺序（`state.closed` → 拒绝新语句 → 在途 lease 归属处理），不会杀别的实例的任务。

health（199，详见 [199 证据](2026-10-13-review-199-health-write-cancellation-evidence.md)）：写入事务不再设 session 级 10 秒预算，改为每条语句事务局部武装轮次剩余；失败路径不再把 ROLLBACK 排在阻塞语句后，客户端已超时的连接直接销毁。

未改：迁移、memory/sqlite、identity/publication/MySQL、包/lock/CI/harness/fixture/tools、`server/index.js`（保留清理调用已通过 `timeoutMs: jobDeadlineMs` + `signal` 传入可信预算，无需改）。

## 4. 测试（198 编号要求 → 实际断言）

新文件 `tests/integration/pg-task-cancellation.test.js`（无 mock，全部真实 PG）：

| 198 要求 | 测试 |
| --- | --- |
| 1 精确 Store pool 等待、短期限失败不进入 body、真实 late 借连接释放 | `a task transaction that cannot borrow a connection fails at its budget and releases the late borrow` |
| 2 自有序列化锁等待 + fence 行锁等待，SQL `active/Lock` 后短预算失败、handler 不进入、**保持测试锁**时该自有 backend 确切结束 | `a task fence blocked on the job row is cancelled by the database while the test lock is held`、`a task transaction blocked on the serialization lock is cancelled by the database` |
| 3 body 真实 SQL 锁等待：短预算失败、不提交业务变更、真实后台结束（非 Promise.race 假通过） | `a body statement blocked on a row lock ends at the budget and never commits` |
| 4 SQL 已 active/等待时真实 abort；失锁/关闭取消后旧 body 不提交 | 同上（观察到 `wait_event_type='Lock'` 后才验收）+ `a task transaction cancelled by store close never commits its protected write` |
| 5 成功任务后同一普通 Store 预算不被污染 | `a successful task transaction does not shorten the ordinary store budget` |

每条「自有 backend 结束」断言都以 `pg_stat_activity` 的**该确切 PID**为准，且断言时机在测试自己的锁仍持有（`pg_locks` 仍 granted）时，未用「释放锁后才成功」替代。观察窗 `<=1000ms`。

关键日志（均自然退出，PG 由各自 run 停止并清理临时目录）：

| 日志 | 内容 | 数量 | 时长 | exit |
| --- | --- | --- | --- | --- |
| `.cache/review/deepseek-198-task-cancellation-final1.log` | 最终 10/10 | 10 pass / 0 fail / 0 cancel / 0 skip / 0 todo | 14773.3644ms | 0 |
| `.cache/review/deepseek-198-negative-control.log` | **改前行为对照**：3 pass / 6 fail | 6 fail | 44678.6103ms | 1 |
| `.cache/review/deepseek-198-close-window-failure.log` | 关闭用例中间版本（task 预算 5000ms、观察窗 3000ms）失败，证明 backend 结束点跟随**任务武装预算**而非 socket 销毁 | 1 fail | 16336.0873ms | 1 |
| `.cache/review/deepseek-198-task-cancellation-run1.log` | 加关闭用例前的首次通过 | 9 pass / 0 fail | 11477.7894ms | 0 |
| `.cache/review/deepseek-198-accepted-25-after-fix.log` | 197 已验收套件（pg-g2-serving + pg-store-readiness） | 25 pass / 0 fail / 0 cancel / 0 skip / 0 todo | 25833.9474ms | 0 |
| `.cache/review/deepseek-198-store-targeted.log` | 原 job/Store 相关定向（pg-store / pg-store-snapshot / pg-store-cluster / pg-cluster-jobs） | 47 pass / 0 fail | 42179.9279ms | 0 |
| `.cache/review/deepseek-198-targeted-unit.log` | cluster-jobs 定向 unit | 25 pass / 0 fail | 548.0795ms | 0 |

negative control 细节：把 `serverBudgetPlan` 临时置空、去掉 health 的局部武装并恢复「ROLLBACK 排后等普通预算」，同一测试文件变成 6 fail：任务类 3 项报 `timed out waiting for: the own ... to end while the lock is held`（backend 一直卡在锁上），health 多项实际耗时 10410/10416/10814ms 才返回（即普通 10 秒预算 / 排队 ROLLBACK），与 root 诊断同一现象。恢复后两个源文件 hash 与上表 after 值完全一致（两次独立 `Get-FileHash` 验证）。

## 5. 边界与未完成

- 本包的取消机制授权为「剩余 server 语句预算**和/或**真实取消能力」，实际采用前者：不引入 `pg_cancel_backend`，因此没有任意 cancel-PID 能力，也没有新的第二连接依赖；后端结束点等于任务武装预算（成功/失败都在任务自己的有界范围内）。
- health 读取路径（`readFingerprint`/`nextCandidates`/`get`）保持 197 已验收语义，未改；其客户端预算仍由各自 round 约束，服务端仅受 pool 自身 `statement_timeout`。
- 成功任务只保证「不缩短」普通预算；任务自身若配置得比普通预算长，任务语句仍以 `min(任务剩余, Store 自身语句预算)` 为界。
- 未提交/未 push/未部署；未安装全局环境；未操作未知进程或资源。本轮自己创建的两个 embedded PG 临时目录（`%TEMP%\dataapi-pg-test-OVXllt`、`%TEMP%\dataapi-pg-test-Kut8vD`）内已无 postgres 进程（实测 `postgres` 进程数 0），但递归删除被本机策略拒绝，按原样保留、未绕过。

## 6. 需要用户/企业决策（最后统一处理）

- 任务事务的默认任务预算取值（现为 `cluster.jobDeadlineMs`，默认 30s）与业务 SLA 的关系。
- 是否需要在任务取消时使用更强的中途取消（自有 PID 的 `pg_cancel_backend`）而非等待武装预算到期。
