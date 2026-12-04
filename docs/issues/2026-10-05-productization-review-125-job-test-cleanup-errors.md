# Review125：任务测试不能隐藏收尾失败

## 复审结论与完成标准

122 handlerStarted与即时runA拒绝观察符合原问题要求。但最终finally的Promise.all(closeA,closeB).catch(()=>{})会把关闭失败全部隐藏，成功路径可能收尾失败仍绿色。仅改测试，不能声称资源全部收尾。实施者自跑3次10/10记录保留；原要求定向一次，之后不再无理由重复。

完成标准：始终释放自己的handler gate，两个coordinator关闭都得到真实结果；收尾失败令该用例失败，已有主要错误也保留，不能被吞或悄悄替换。runA即时观察不改，接替/历史/状态断言全部保留。

## 修改范围

仅tests/integration/pg-cluster-jobs.test.js及122/125证据MD。生产cluster与其他生产源码、启动测试123、harness/runner/package/lock冻结。

使用allSettled等待两个已有有界close并检查所有结果；若有失败，明确失败（可以AggregateError带主要错误）。不能用catch空处理，不能延长预算掩盖关闭失败。定向真实jobs包一次后冻结；root等123同时完成再统一定向与完整默认PG。

## 状态

交原DeepSeek V4.1 Flash实施；122尚未root最终接受。

## 证据（2026-10-05 DeepSeek V4.1 Flash 实施）

改动仅 `tests/integration/pg-cluster-jobs.test.js` dropped-lock 用例的 finally 收尾段；生产 cluster、其他生产源码、123 启动测试、harness/runner/package/lock 均冻结未动。122 的 `handlerStarted` barrier、`runA` 即时观察、接替/历史/状态断言全部保留。

1. 无论成功或失败都先 `releaseA()` 释放自有 gate。
2. 用 `Promise.allSettled([instanceA.close({ timeoutMs: 2000 }), instanceB.close({ timeoutMs: 2000 })])` 等待两个既有有界 close 的真实结果，`catch(() => {})` 已删除。
3. 任一 close 失败即让该用例失败：单个失败抛出真实关闭错误，多个失败抛 `AggregateError`。若同时存在主要断言失败，抛 `AggregateError([primary, ...cleanupFailures], ..., { cause: primary })`，主要错误保留在 `cause` 与 `errors` 中，未被吞、未被替换。
4. 无收尾失败时，主要错误在 finally 之后原样重新抛出；关闭预算仍为 2000ms，未借延长预算掩盖失败。

验证：嵌入 PostgreSQL 16.14，`npm run test:postgres -- tests/integration/pg-cluster-jobs.test.js`，定向一次。

| 运行 | 结果 | 证据 |
| --- | --- | --- |
| 1 | 10 pass / 0 fail / 0 cancelled，退出码 0 | `.cache/review/deepseek-125-jobs-targeted-pg.log` |

日志无 unhandled / not ok / `ERR_TEST_FAILURE`；嵌入 PG 自然停止并清理临时数据。收尾异常路径另以等价控制流微验证：clean 通过不抛、仅收尾失败抛真实关闭错误、主要错误叠加收尾失败抛 `AggregateError`（`cause` = 主要错误）。122 的三次 10/10 记录保留存档。

后续（review-129）：该 allSettled 收尾逻辑抽为文件内 `closeCoordinators`，并应用到所有持 gate/长 handler 用例；`withSchema` 的 drop 与顶层 `pool.end`/`admin.end` 也改为有界且失败可见（`boundedPoolEnd`、AggregateError 保留主要错误），详见 `docs/issues/2026-10-05-productization-review-129-default-job-suite-hang.md`。
