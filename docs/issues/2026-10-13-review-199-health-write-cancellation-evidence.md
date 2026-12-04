# Review199 实施证据：健康写入的真实期限与错误收尾

日期 2026-10-13。实施者 DeepSeek V4.1 Flash（唯一），与 198 同一实际取消机制同批交付。总证据见 [198 证据](2026-10-13-review-198-task-transaction-cancellation-evidence.md)。

## 1. 实际诊断（root 提供的真实证据）

`.cache/review/root-198-health-write-timeout-diagnostic.log`：自有 embedded PG、隔离 schema、正式 Store 协调池 + health。先写 unhealthy/run1；自己 Client 持该健康行 `FOR UPDATE`；`health.record(healthy, run2)` 使用单调 deadline 400ms。

- INSERT 实际 `active/Lock`，并对应**该确切自有 PID**。
- 650ms 观察：函数仍未返回、PID 仍 active/Lock；解除测试锁后 738.3538ms 才返回 deadline 错误；原健康状态仍 unhealthy（不提交保护本身是对的）。
- health.js 83399B7E2D57B9DB1B6504A09DD39D9DA5CD20D65CA774271FC5A23A0DB72DBC、shared.js 6FB05F7B9A031CF4A4B4A25C155E1254ABEBD9E16C0D12F99351E1562152784C 前后相同；诊断自然 exit 0、自有资源全结束。

已核实路径：`record` 先在 session 上固定 `SET statement_timeout = 10000`，然后每条语句按剩余做客户端 `queryBounded`；超时后 catch 仍把 `ROLLBACK` 排到还在等锁的 INSERT **之后**，并用完整普通预算等待。因此整轮 400ms 耗尽后函数仍在等，真实 SQL 也没停。

## 2. 实现（health.js：83399B7E…2DBC → 5821A37A…F506）

- 去掉 session 级 `SET statement_timeout = 10000`。它在池化连接上会残留，属于对后续普通协调查询的污染；现在改为**每条写入语句**先做事务局部武装 `SELECT set_config('statement_timeout', $1, true)`，取值 = `min(health.statementTimeoutMs, 本轮剩余)`。默认（无 deadline）即为原来的 10 秒语义，但不再残留。
- 失败路径区分连接状态：客户端已判定不可信（竞速到期）的连接**立即销毁**，不再把 ROLLBACK 排在阻塞语句后；只有语句错误留下的正常打开事务才用**本轮剩余**（不再是完整普通预算）做有界 ROLLBACK，随后同样销毁。未知/在途连接的事务状态永不复用。
- `mapQueryError` 现在把服务端 `57014` 只有在轮次确实耗尽时才报告为轮次期限；否则仍按普通 store 失败分类，避免把池自身超时误报成轮次期限。
- 未改：源→job→health 锁顺序、指纹重新检查、job 当前 running/run_id 线性化、取消/过期后不提交、stale/disabled/deleted 视图；health 读取路径（`readFingerprint`/`nextCandidates`/`get`）保持 197 已验收语义。

## 3. 实际验证（review199 的两条要求 + 预算复原）

同一真实测试文件 `tests/integration/pg-task-cancellation.test.js`（SHA256 1227CBCE15AAAD1E1BF9ED3CD26DE15FFF8571C3870AC5EB8DCF55CD7AB0F128）：

| 199 要求 | 测试 | 观察到的实际状态 |
| --- | --- | --- |
| 真实 deadline 中途取消，测试锁仍保持、确切自有 query/backend 结束、旧状态未改 | `a health write blocked on the health row is cancelled at its round deadline without committing` | 先等到协调池那条 INSERT 在健康行锁上 `wait_event_type='Lock'`，再取该确切 PID；调用在 400ms 轮次内失败（`<1000ms`，实际约 0.47–0.6s），测试锁仍 granted，该 PID 变为非运行态；`health.get` 仍是原 unhealthy |
| job fence 行同样受同一轮次预算约束 | `a health write blocked on the job fence row is cancelled at its round deadline` | 等锁后取确切 PID，轮次内失败、锁仍持有、backend 结束 |
| 真正的中途 abort（不是前置 abort）：SQL 已在等待时发出取消，仍由数据库在轮次内结束且不提交 | `a cancelled health round ends its blocked write without committing` | `controller.abort()` 之后立刻断言该 PID **仍在等待**（证明不是语句开始前就被拒），随后调用在轮次内失败、锁仍持有、backend 结束、旧状态不变 |
| 成功写入正确复原预算、不污染后续普通协调查询 | `a successful health write leaves the coordination statement budget intact` | 400ms 轮次成功提交后，同一协调连接再做一次真实被锁阻塞的普通语句，800ms 时仍未结算（说明池的 5 秒预算没被 400ms 覆盖），释放锁后成功返回 |

## 4. 数量、耗时与自然退出

- 最终：`.cache/review/deepseek-198-task-cancellation-final1.log`，10 pass / 0 fail / 0 cancel / 0 skip / 0 todo，14773.3644ms，自然 exit 0，embedded PG 停止并清理临时目录。
- 改前对照（同时覆盖 199 的路径）：`.cache/review/deepseek-198-negative-control.log`，其中 health 三项分别耗时 10410ms / 10416ms / 10814ms 才返回——正是「排队等普通 10 秒 ROLLBACK」的实测形态；其余断言仍正确（不提交为真）。
- 197 已验收 25 项在改后仍 25/25：`.cache/review/deepseek-198-accepted-25-after-fix.log`，25833.9474ms，自然 exit 0。

## 5. 边界

- 写入路径的取消由「轮次剩余的服务端语句预算 + 不可信连接立即销毁」实现，未引入对任意 PID 的取消能力。
- health 读取语句（版本读取/候选读取/`get`）不在本次授权改动范围，仍保持原语义：客户端受轮次预算约束，服务端受池自身 `statement_timeout`。
- 未提交/未 push/未部署；未触碰未知进程与未知资源。
