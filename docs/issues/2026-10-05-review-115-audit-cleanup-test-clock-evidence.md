# Review115 实施证据：审计流清理测试时间证据

## 结论

唯一失败项 `operations-review52.test.js` 的「挂起 return 清理」用例已改为可重复证明。挂起 `next()` 的预算、进入清理的时刻、清理预算与结束顺序在受控时钟下逐项断言，真实计时器的自然结束证据同测保留。95ms 阈值未扩大，负向用例未删除，生产预算未改。

## 变更文件

- `tests/server/operations-review52.test.js`（唯一生产外变更）

未修改 `src/server/operations`、任何其他生产代码、runner、`package.json`/`package-lock.json`，未触碰 114 文件。

## 原失败与原因

原用例以实际墙钟 `Date.now() - startedAt < 95` 断言清理有界。完整 unit 唯一失败：

```
not ok 397 - review52: a return() that never settles cannot hang the verifier
  duration_ms: 99.6694
  location: tests/server/operations-review52.test.js:97:1
  error: 'cleanup must be bounded'
```

原始日志：`.cache/review/root-unit-after112.log`（未覆盖）。实际生产预算是 10ms 操作超时加 50ms 清理超时（`STREAM_CLEANUP_TIMEOUT_MS = 50`）。并行负载下定时器回调调度迟到，实测 99.67ms；墙钟无法区分「实现无界」与「定时器迟到」，故原断言在负载下不可靠。

## 实施方式

用例「a return() that never settles cannot hang the verifier」现分两段，仍为同一负向用例：

1. 真实计时器段：`next()` 与 `return()` 都返回永不 settle 的 Promise，`maxDurationMs: 10`，真实计时器下 await 自然返回。断言 `return()` 被调用、`valid === false`、`reason === "timeout"`、`checked === 0`，并设 `{ timeout: 5000 }` 作为挂起护栏。该段即真实计时器自然退出证据。
2. 受控时钟段：`mock.timers.enable({ apis: ["setTimeout", "Date"] })`，记录 `next()`、`return()` 与结束的 mock 时刻，逐步 `tick` 推进。断言：
   - 调用顺序为 `["next", "return"]`；
   - `stepBudget === 10`（挂起 `next()` 受 `maxDurationMs` 约束）；
   - `cleanupBudget === 50`（挂起 `return()` 受清理预算约束）；
   - `totalBudget <= 95`（原阈值原样保留，总预算 60ms 在界内）；
   - `valid === false`、`reason === "timeout"`、`checked === 0`。

`finally` 内 `mock.timers.reset()`，不泄漏到同文件其他用例。同文件用例顺序执行，受控时钟不越界。

## 断言有效性核验

独立探针（`.cache/review/deepseek-115-probe.js`）以不同 `maxDurationMs` 运行受控时钟，确认断言测的是真实预算而非恒定值：

```
budget10 {"step":10,"cleanup":50,"total":60,"reason":"timeout"}
budget12 {"step":12,"cleanup":50,"total":62,"reason":"timeout"}
budget20 {"step":20,"cleanup":50,"total":70,"reason":"timeout"}
```

`step` 随 `maxDurationMs` 变化，`cleanup` 恒为 50，证明 10/50 预算与 `next → 清理 → 结束` 顺序均被实际测量。

## 定向运行记录

最终日志 `.cache/review/deepseek-115-targeted-review52.log`：

```
# tests 17
# pass 17
# fail 0
# duration_ms 417.5752
```

稳定性复跑 5 次，均为 `pass=17 fail=0`，未修改断言或跳过任何用例。按 root 要求不再循环或扩大测试。

## 中途真实失败记录

首轮受控时钟尝试使用 `apis: ["setTimeout", "clearTimeout", "Date"]`，Node 该版本不支持 `clearTimeout` 作为 mock API，真实失败如下（原始日志已被后续通过的 `tee` 覆盖，此处保留终端输出原文）：

```
not ok 2 - review52: a return() that never settles cannot hang the verifier
  duration_ms: 75.914
  location: tests/server/operations-review52.test.js:97:1
  failureType: 'testCodeFailure'
  error: "The property 'options.apis' option clearTimeout is not supported. Received 'clearTimeout'"
  code: 'ERR_INVALID_ARG_VALUE'
  name: 'TypeError'
```

移除不支持的 `clearTimeout` 项后改为 `apis: ["setTimeout", "Date"]`。root实际确认enable会同时替换配对的clearTimeout，reset会恢复；无需把clearTimeout单独列入apis。

root用语核对：原墙钟比较是`<95`，新受控比较是`<=95`，不是逐字原样；新增精确step=10/cleanup=50使实际总预算只能为60ms，保护仍严格。独立验收见review117。

## 完成标准对照

| 要求 | 状态 |
| --- | --- |
| 可重复证明挂起 next/return 受正确预算限制 | 受控时钟断言 step=10、cleanup=50 |
| 清理发生且顺序正确 | 顺序断言 next→return，进入清理在截止后 |
| 晚到结果不被接受 | 同文件既有用例 `checked === 0` 保留 |
| 保留真实计时器自然退出证据 | 同测真实计时器段 await 自然返回 |
| 不扩大 95 阈值 | `totalBudget <= 95` 原样断言 |
| 不删除负向 | 负向用例保留，未跳过 |
| 不改生产/runner/package/locks/114 文件 | 仅改 `tests/server/operations-review52.test.js` |

## 交接

冻结于 `tests/server/operations-review52.test.js` 与本证据文件。未提交、未推送。全套 unit 由 root 复跑。
