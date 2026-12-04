# Review 146 证据：G1 双 HTTP 服务验收的真实失败收尾

**日期**：2026-10-06　**Node**：v22.22.1　**PostgreSQL**：16.14（`scripts/run-pg-tests.js --embedded` 真实 embedded 集群）

**范围**：仅改 `tests/integration/pg-store-cluster.test.js` 与本证据 MD。所有生产、公共 PG helper、135 冻结包、107 迁移/备份 helper、`package.json`/`package-lock.json`、CI 均未改。**不声称 G1 通过。**

## 固定文件（冻结基准）

| 文件 | SHA256 |
|---|---|
| `tests/integration/pg-store-cluster.test.js` | `9279065F24CB98DF805711852B0EE4125E816F3F07938828C0A380F7C6F25F53` |

生产文件哈希未随本任务变化（本任务未写入 `src/`）。原三项真实双实例功能断言逐字保留，未删未松。

## 四项收尾缺口与修订

1. **serverA/serverB.close `.catch(() => {})` 空吞**：改为 `closeServerBounded`，用被引用的有界 timer 观察真实关闭；失败写入 `cleanupErrors`，不吞不掩盖。
2. **closeStore 先失败再重试、原失败未记录**：`closeStoreBounded` 把第一次失败**始终**记为 `cleanupErrors` 条目（带 `closeAttempt=1`、`retried=true`）并 `console.warn` 留痕；重试只用于继续确认真实关闭，若重试也失败则同时保留两次失败（`AggregateError`）。
3. **`Promise.all` 任一拒绝提前结束、另一 Store 可能未收尾**：四个自有资源改为**按序、逐个观察**——先 server A、server B，再 store A、store B；任一关闭失败都不阻止后续资源关闭，随后才回到 `withTestSchema` 的 DROP。
4. **正常三项绿不代表失败路径已关闭**：新增受控负向，用真实对象包装在**真实 close 完成之后**返回一次受控拒绝，验证主要错误保留、清理错误随主要错误一起保留、其余资源仍全部关闭；未 mock 真实发布/SQL/HTTP 结果，未模拟 close 事件。

## 完成标准对照

| 标准 | 实现 | 观察点 |
|---|---|---|
| 四个自有资源 server 先、Store 后全部完成观察 | 顺序关闭四个资源 | 负向断言四个 wrapper 的完成标记均为真 |
| 无空 catch | 全部失败路径显式记录 | `cleanupErrors` / `console.warn` |
| 主要断言失败与收尾失败共同保留 | `mainError.instanceCleanupErrors = cleanupErrors` 后 `throw mainError` | 负向断言 `error === sentinel` 且清理条目可见 |
| 所有关闭有界 | 每次关闭都有被引用 timer 的外层上限 | `withDeadline` |
| 第一次失败/重试事实可见 | 首次失败记条目 + warn；重试再次有界 | 日志中可见 `close failed on attempt 1; retrying once` |
| 不凭统计证明关闭 | 以真实 `close()` 完成（wrapper 内 `await` 真实方法）确认 | 负向断言 Store A 真实关闭后才失败并重试一次 |

## 预算说明（复用既有预算，不放大既有门槛）

| 资源 | 自身既有预算 | 外层有界余量 | 说明 |
|---|---|---|---|
| server（HTTP/retention/datasource） | `closeTimeoutMs` 默认 5000ms（`src/server/index.js`） | `SERVER_CLOSE_OUTER_BUDGET_MS = 15000` | 既有 5s + 10s 余量，仅防挂死 |
| store（PG pool） | `closeTimeoutMs` 默认 40000ms（postgres store） | `STORE_CLOSE_OUTER_BUDGET_MS = 45000` | 既有 40s + 5s 余量，仅防挂死 |

外层余量只包住资源**自身**的既有预算，不放宽被测资源预算；本包未新增或放大任何既有 test 门槛，也未加长等待。

## 负向覆盖

`a primary failure is preserved while every owned resource still closes`：

- body 抛 sentinel 作为主要错误。
- `storeA.close` 被包装为：先 `await` 真实 `close()`（真实关闭已完成），再**一次**受控拒绝（`KernelError SQLAPI_DATASOURCE_UNAVAILABLE`）。
- 断言：抛出的错误就是 sentinel（主要错误保留）；`error.instanceCleanupErrors` 含该受控拒绝；`serverA/serverB/storeB` 的关闭均真实完成；`storeA` 真实关闭后恰好重试一次（`storeACloseAttempts === 2`）。

## 命令与结果

| 命令 | 结果 | 自然退出/清理 |
|---|---|---|
| `node scripts/run-pg-tests.js --embedded tests/integration/pg-store-cluster.test.js` | **4/4 pass, 0 fail, 0 skip**，3124.77 ms | embedded PG `stopped and temporary data removed`；两个自有 schema drop、池释放，无残留 child；日志 `.cache/review/deepseek-146-pg-store-cluster-final.log` |

```text
ok 1 - instance A publishes and instance B reads and invokes it                          847.39 ms
ok 2 - concurrent activation of two candidates yields one release and one 409            722.29 ms
ok 3 - a management transaction with a failing audit write leaves no change across instances 596.84 ms
ok 4 - a primary failure is preserved while every owned resource still closes            438.26 ms
# tests 4  # pass 4  # fail 0
```

负向运行日志中可见首次失败与重试留痕：

```text
[pg-store-cluster] store A close failed on attempt 1; retrying once: Error: controlled close rejection after a real close
```

## 保留的旧日志

- `.cache/review/deepseek-146-pg-store-cluster-final.log`：本包冻结运行（4/4），新文件名，未覆盖任何旧日志。
- root 独立 `node scripts/run-pg-tests.js --embedded tests/integration/pg-store-cluster.test.js` 的运行结果由 root 侧保留；本包未改动其日志。
- 旧 136 默认 206 绿色结果保留，不因本包改变；本包只补具体失败清理，不否定真实正常覆盖。

## 边界

- 只改本测试与证据；生产事务/发布/HTTP 未改，未 mock 真实发布/SQL/HTTP 成功结果。
- 未跑全 unit / 默认 PG / UI 重复；135 包与 107 文件未改。
- G1 仍待 107 最终验收，本包不宣告 G1 通过。
