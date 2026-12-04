# Review122：故障转移测试等待真实handler开始

## 状态与完成标准

2026-10-05已派发DeepSeek V4.1 Flash独立测试代理；本包不代表G2正式接入。root完整默认PG204项198通过2失败4取消，196.784秒自然退出并停清自有库，日志`.cache/review/root-default-pg-after119.log`。

实际失败`pg-cluster-jobs.test.js:191` dropped lock connection用例：unhandledRejection，`Cluster job coordinator could not start job 'idp-sync'`，job-start阶段而不是handler运行期。测试只等pg_locks可见，就terminate_backend；锁取得之后startRun事务仍未提交、handler未安装abort观察，可能先被终止。runA也直到多次异步操作后才await，早期拒绝形成unhandledRejection。

完成标准：运行期锁丢失用例必须证明handler真实已进入并注册abort观察，再断开自己的backend；等待及失败收尾有界，早期拒绝立即观察并最终真实失败而不吞掉，接替与旧run不得覆盖新状态断言保留。

## 文件范围与要求

仅tests/integration/pg-cluster-jobs.test.js及必要测试helper、本文件证据。冻结src/server/cluster、所有生产、121文件、harness/runner/package/locks。真实生产bug须报告root写MD后才能扩范围。

1. handlerStarted独立barrier在handler中abort监听安装后发出；用有界等待，不以锁可见、固定sleep或扩大时间预算替代。再核对该自有schema/job锁backend并真实terminate。
2. runA从创建起附上观察，但最终必须assert真实outcome/异常；不能catch后吞异常当通过。finally释放自有gate、等待/关闭自己的coordinator，失败不能遗留挂起handler。
3. 保留另一实例接替、handlerCancelled=true、旧run failed/lockLost、持久历史failed/ok、当前job保持新状态的全部断言；不能删除完整失败、跳过或改生产返回规则。
4. 早于handler开始的连接丢失属于job-start失败，既有启动失败测试保护保留，与运行期取消区别写明。
5. 单次真实jobs包通过后写证据冻结；root独立针对性及完整默认PG。若仍实际失败，报告精准阶段，不循环假绿。

## 证据（2026-10-05 DeepSeek V4.1 Flash 实施）

改动只落在 `tests/integration/pg-cluster-jobs.test.js` 的 dropped-lock 用例；生产 cluster 源码、其他生产源码、121 文件、harness/runner/package/locks 均未触碰。

1. `handlerStarted` 独立 barrier：handler 内安装 abort 监听后立刻置位，用例以 `waitFor(..., { timeoutMs: 5000 })` 有界等待，再核对自有 schema/job 的 advisory-lock backend 并 `pg_terminate_backend`。不再以 pg_locks 可见为准——锁在 start 事务提交前就已授予，终止落在该窗口即为 job-start。
2. `runA` 创建即挂观察：`.catch` 记录 `earlyRunAFailure`，避免 unhandledRejection；断言处先 `if (earlyRunAFailure) throw earlyRunAFailure` 再 `await runA`，真实失败不被吞。正常路径断言 `status=failed`、`lockLost=true`、`handlerCancelled=true`。
3. `try/finally`：先 `releaseA()` 释放自有 gate，再 `Promise.all([instanceA.close({ timeoutMs: 2000 }), instanceB.close({ timeoutMs: 2000 })])`，失败不留挂起 handler、不遗留锁会话。
4. 既有断言全部保留：另一实例接替 `skipped → ran`、history `["failed", "ok"]`、job `last_status = ok`、`current_run_id = null`。运行期取消与 job-start 失败的区别写在用例注释中；job-start 由 `tests/server/cluster-jobs.test.js` 保护，未改动。

验证：嵌入 PostgreSQL 16.14，`npm run test:postgres -- tests/integration/pg-cluster-jobs.test.js`，同一 jobs 包连续三次全绿。

| 运行 | 结果 | 证据 |
| --- | --- | --- |
| 1 | 10 pass / 0 fail / 0 cancelled，退出码 0 | `.cache/review/deepseek-122-jobs-targeted-pg.log` |
| 2 | 10 pass / 0 fail / 0 cancelled，退出码 0 | `.cache/review/deepseek-122-jobs-targeted-pg-run2.log` |
| 3 | 10 pass / 0 fail / 0 cancelled，退出码 0 | `.cache/review/deepseek-122-jobs-targeted-pg-run3.log` |

三次日志均无 unhandled / not ok / `Cluster job coordinator could not start job`；每次嵌入 PG 均自然停止并清理临时数据。无生产 bug 需要上报，范围未扩。

后续（review-125）：上述 finally 收尾原为 `Promise.all(...).catch(() => {})`，会隐藏关闭失败；已改为 `Promise.allSettled` 显式失败并保留主要错误，详见 `docs/issues/2026-10-05-productization-review-125-job-test-cleanup-errors.md`。handlerStarted barrier、runA 即时观察与全部断言语义不变。

后续（review-129）：默认入口挂起定位为 mutex 用例同样只等锁可见就断言行数；同一 barrier 规则已扩展到该用例及全部持 gate/长 handler 用例，收尾统一为 `closeCoordinators`/`boundedPoolEnd` 并去掉清理吞错，详见 `docs/issues/2026-10-05-productization-review-129-default-job-suite-hang.md`。
