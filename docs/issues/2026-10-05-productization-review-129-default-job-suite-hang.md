# Review129：完整默认PG中的任务测试卡住

## root实际结果与完成标准

123/125冻结后root启动21/21自然18.380秒、jobs10/10自然23.897秒；但完整默认PG21:48:09开始，21:54:27仍未结束。harness最后23项通过输出停于21:51:17，当前唯一本轮未结束测试child13840为pg-cluster-jobs.test.js，父9120为本轮node --test，祖父25480为本轮run-pg-tests.js。root以CreationDate/ParentProcessId/实际命令核实归属，不涉及旧未知PG进程。

日志`.cache/review/root-default-pg-after123-125.log`。不能把定向绿当默认入口通过；root将仅终止已证明自有的卡住测试child，让父测试运行器记录失败、外层正常收尾自己的PG。该运行记录必须说明人为有界终止，不能写成所有测试自然退出。

完成标准：查明具体卡住阶段，所有handler gate/协调器在失败也有界收尾，再删除自己的schema；drop/schemaExists/pool.end等待不会无限。完整默认PG在真实并发负载下自然结束并全部通过，才能接受106。不能通过默认改串行、跳过jobs/负向、延长预算或忽略清理错误造绿。

## 修改范围与要求

仅tests/integration/pg-cluster-jobs.test.js与129/122/125证据；生产cluster、启动测试、公共helpers/harness/runner/package/locks冻结。首先只读诊断，通过测试侧阶段信息确认卡在哪个子用例/关闭/schema删除，再修实际测试时序与收尾；如发现生产问题提供具体源码/复现，root另写MD后扩改，不自行改生产。

- 全部有gate/长handler的测试，即时观察拒绝且失败保留，finally释放自己的gate并关闭coordinator后才drop schema。不能只drop并吞错误再等pool.end无限挂起。
- 等待handler运行期的断开/取消应有明确handler-start证明；其他用例若只是持锁竞争无需机械加屏障。真实事务状态与handler执行先后区别保留。
- 删除仅本次随机schema；DDL锁等待与admin查询/最终end明确有界且失败可见，不能把schemaExists失败当false或清理失败吞掉。不要中断别的运行/schema/外部进程。
- 需要诊断时可以在测试侧输出安全阶段信息，不能输出连接秘密；说明哪个Promise/PG锁造成等待，不能凭猜测宣称根因。
- 定向受影响包一次，默认完整入口一次验证实际并发问题；日志使用不同名字不覆盖历史。稳定后冻结交root独立完整复跑，不追加无理由重复。

## 状态

交原DeepSeek V4.1 Flash任务测试代理诊断修订，107/126继续等待106验收；G0–G6目标保持。

## root本轮最终失败记录

仅终止自有jobs测试child后，默认入口exit1：206项，204通过、2失败、0取消/跳过，432.227秒；自己的PG最终停止并清理目录。两处失败为子用例one instance runs while the other skips, then the other takes over，以及外部有界终止导致的整个jobs文件失败。启动21项均在完整入口通过。该运行不是全部测试自然退出，不计通过。

## 证据（2026-10-05 DeepSeek V4.1 Flash 实施）

卡住阶段定位（与 root 观察一致）：卡在 `pg-cluster-jobs.test.js` 的 "one instance runs while the other skips, then the other takes over"。该用例只等 advisory lock 在 pg_locks 可见就查 `cluster_job_runs` 行数，但锁先于 start 事务提交授予，A 的 start 事务尚未 COMMIT，其他会话读到 0 行（预期 1）→ 断言失败。失败路径既未 `releaseA()`，也无 finally 关闭 A/B，`withSchema` 随即 `DROP SCHEMA … CASCADE`，等待 A 锁会话上仍未结束的事务 → 无限等待，即为默认入口挂住处。

修改（仅 `tests/integration/pg-cluster-jobs.test.js`）：

1. mutex 用例加 `handlerStarted` 屏障：先有界等待（5000ms）handler 开始，再做行数断言；`runA` 创建即 `.catch` 观察，拒绝不吞；try/finally 先 `releaseA()` 再关闭 A/B。
2. 全部持 gate / 长 handler 用例同规则：shutdown-waits、budget、stuck-run 各自 try/finally 释放自己的 gate 并关闭 coordinator，之后才由 `withSchema` drop schema。stuck-run 先证明 handler 已启动，再以有界 close 取消并断言 `handlerCancelled`。
3. `withSchema` 清理去掉 `.catch(() => {})`：drop 失败使该用例失败；若同时有主要错误，用 `AggregateError` 且 `cause` 保留主要错误。
4. 顶层 finally：逐 schema drop 后再 `schemaExists` 校验（不再 `.catch(() => false)` 把未知当 false）；`pool.end`/`admin.end` 经 `boundedPoolEnd` 5000ms 上限；任一清理失败抛 `AggregateError` 并保留 bodyError。
5. 收尾统一走文件内 `closeCoordinators`（allSettled、失败可见、主要错误保留）与 `boundedPoolEnd`；admin/pool 连接加 15s `statement_timeout`，作为 DDL/查询的有界下限。

验证：嵌入 PostgreSQL 16.14，`npm run test:postgres -- tests/integration/pg-cluster-jobs.test.js` 定向一次 10/10、退出码 0、PG 自然停止并清理临时数据，日志 `.cache/review/deepseek-129-jobs-targeted-pg.log`；无 unhandled / not ok / 超时等待。完整默认入口待 126 源码冻结后由本代理再跑一次。

### 完整默认 PG 一次（2026-10-05，126/131/132 冻结后）

`npm run test:postgres`（真实默认入口，嵌入 PostgreSQL 16.14，未改默认选择/未跳过/未加预算）：`# tests 206`、`# suites 6`、`# pass 206`、`# fail 0`、`# cancelled 0`、`# skipped 0`、`# todo 0`，`# duration_ms 184782.6716`，退出码 0；嵌入 PG 自然停止并清理临时数据。日志 `.cache/review/deepseek-129-default-pg.log`（新名，不覆盖任何历史），无 unhandled / `ERR_TEST_FAILURE` / `cancelledByParent` / 超时等待。

jobs 文件本次 9/9 子用例全绿（`ok 24 - real PostgreSQL cluster job coordinator`），含此前挂起的 `ok 2 - one instance runs while the other skips, then the other takes over`；启动等其余包同时在默认入口内通过。本次为自然整包退出，与 root 之前 432.227s 人为终止记录（204 通过/2 失败）不同。本代理运行窗口内未新增遗留 `dataapi-pg-test-*` 目录或 PostgreSQL 进程（`%TEMP%` 中的既有目录与 20:02 起的 postgres 进程早于本次运行，未触碰）。定向 10 绿不构成 G1 通过；最终默认入口由 root 独立复跑认定。

具体原始失败：pg-cluster-jobs.test.js:175，断言a skipped instance must not add a run row，实际0、预期1。源码150竞争用例仅等pg_locks可见，在A开始事务尚未提交时就断言run row=1；失败后尚未releaseA，也无finally关A/B，withSchema先drop等待A未结束事务，因此卡住。这里既有“run row必须已提交”断言，必须等A handlerStarted/已提交证明再断言，不能删数量断言或只等锁可见。gate/协调器失败收尾须在drop之前完成，真实错误不吞。
