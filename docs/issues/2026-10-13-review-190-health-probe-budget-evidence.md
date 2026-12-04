# Review190 证据：健康探针整轮期限与有界读取的真实数据库结束

日期 2026-10-13。执行者单一 DeepSeek V4.1 Flash（health194 接续 182），主代理 root 复审。范围：190 整轮预算 + 193 读等待归属 + 195 有界读取实际结束 + 196 恢复设置的同一期限。不含 191 性能。

## 结论

190 生产改动（datasource 整轮期限、Store 最小有界读取）、195 的实际数据库取消、196 的恢复期限修正，已在固定源码上完整验证：合并 25 项 25/25、0 fail/cancel/skip、自然退出 0、自有 embedded PG 停止、无残留 postgres 进程。运行前后五个目标文件 SHA256 相同。

固定源码哈希（运行前后一致）：

| 文件 | SHA256 |
| --- | --- |
| src/server/datasource/index.js | 0640cffaa7434fb6c04e59c2a9e1cbdb7561f32667078330debf9600d62add6d |
| src/server/store/postgres.js | 7cb37a32af8da1ef615ed7dfff164669f42aa855b8af720722f555741535ff41 |
| src/server/cluster/health.js | 83399b7e2d57b9db1b6504a09dd39d9da5cd20d65ca774271fc5a23a0db72dbc |
| tests/integration/pg-g2-serving.test.js | c7972f7a6e448c37e3e6d6bf1f9350d670030cb8520d41e0b45d283994b7a951 |
| tests/integration/pg-store-readiness.test.js | dc6f368647da34b09a7ae3821eb74cba8d7c8ed69d4da4bc44ad359d9f124a8b |

## 保留的失败记录（不删改）

| 日志 | 结果 | 失败点 |
| --- | --- | --- |
| .cache/g2-run190.log | 19/20，20329.8372ms | 第20项池等待返回了数据源行而非 deadline；旧测试标题仍在，位置 pg-g2-serving.test.js:1413 |
| .cache/g2-run190b.log | 24/25 | readiness 池队列项 `5 !== 1`（默认版本断言仍写死 1），即 192 缺口 |
| .cache/g2-run190c.log | 24/25，27240.1616ms | 第20项 `timed out waiting for: the bounded read to wait on the test's own row lock`（窗口内未观察到锁等待） |
| .cache/g2-run190d.log | 24/25，22433.5985ms | 第20项 `the blocked read's own backend is really gone` `1 !== 0`（client 已放弃，PG 后台仍存在），即 195 缺口 |
| .cache/review/root-194-health-store-read-fixed.log | exit 1 | 400ms 整轮、650ms 后该确切自有读 PID 仍为 1；`actual own reading backend must end before unlock` |
| .cache/g2-run190e.log | 19/20 | 195 修复后第20项当时的读/close 步骤失败：按 schema SQL 文本识别 idle backend 已不再成立（恢复语句成为该连接最后一条 SQL），属测试归属识别问题，非生产回归；已改为按本测试唯一 label 识别 |

## 生产改动

1. src/server/datasource/index.js（哈希 0640cffa…，190）：每次 await 与每个副作用开始前重查同一单调期限/取消；删除零预算回退（原先 `roundBudget(x) || x` 会把 0 预算恢复成默认值）；借连接后、查询后都核对期限，过期不得返回 `ok:true`；`resolvePinned` 真正接收内部缩短的 DNS 预算；按 id 读取走 Store 的 `getWithin` 而非无预算 `get`。DNS pinning、白名单、TLS、错误分类与清理归属不变。
2. src/server/store/postgres.js（哈希 7cb37a32…，190+195+196）：新增内部 `datasources.getWithin` 与其专用 `boundedRead`。`boundedRead` 在同一 lease 上先按剩余预算写入 server 端 `statement_timeout`（`set_config(..., false)`，session 级），使真正卡在 PG 内部的语句（例如表锁等待）由数据库自身在整轮期限取消，而不是只让本地放弃；被取消（SQLSTATE 57014）映射回整轮 deadline 错误；成功返回前恢复普通 `budgets.statementTimeout`，恢复调用本身仍受同一 deadline 约束（发送前/返回后 `assertAlive`），期限已耗尽则不发恢复 SQL 并销毁该连接；行解密后再次核对期限（196）。任何失败都销毁 lease，不把未恢复的连接放回池中，也不把恢复失败当成功。
3. tests/integration/pg-g2-serving.test.js（哈希 c7972f7a…，193+195+196）：池等待必须命中 Store 自身读池（Store max1 + 自身事务真实持有该连接）；真实 `pg_stat_activity` active/Lock 观测并记录确切自有 PID；锁仍由测试持有时读取返回 deadline；该确切 backend 在锁仍持有时实际结束（≤1000ms 短有界观测）；前置取消只声明为前置（未声称中途取消）；短 `getWithin` 成功后正面验证普通预算已恢复（同一 PID 复用、实际等待超过整轮仍成功）；正向解密；`store.close()` 结束自有 backend。

池等待一步的持有者是测试自己创建的 Store 事务（`store.transaction`），Store max1 保证它是唯一可取连接者；该步的 `deadline` 失败断言本身有判别力，因为池未被占用时读取会直接成功返回该行（这正是 .cache/g2-run190.log 的原始失败形态）。该步未额外在 `pg_stat_activity` 中观测持有者，冻结源码后未再改动。

## 受控 factory 证据

- 修复前 .cache/review/root-190-health-probe-expiry.log：`{"expired":true,"result":{"ok":true},"queries":1,"releases":1,"ends":1}`，到期后仍发出 SELECT 并报成功。
- 修复后 .cache/review/root-194-health-probe-expiry-fixed.log：`{"controlledFactory":true,"expired":true,"result":{"ok":false,"error":"deadline"},"queries":0,"connects":0,"releases":0,"ends":1,"sourceHash":"0640cffaa7434fb6c04e59c2a9e1cbdb7561f32667078330debf9600d62add6d","unchanged":true}`，`OWN_CONTROLLED_REGISTRY_CLOSED`。受控 factory 只证明预算边界，不代替真实数据库验证。

## 真实 PostgreSQL 证据

- 诊断（旧代码） .cache/review/root-190-health-store-read-budget.log：50ms 整轮、真实锁等待、150ms 后仍未结束，解除锁后 212.4776ms 才返回 deadline；记录当时 datasource 651b8c…、Store 3d5be7…→72ca55…，作为旧实现不遵守预算的诊断，不当作新修复验收。
- 失败（195） .cache/review/root-194-health-store-read-fixed.log：见上表。
- 修复后：合并 25 项第 20 项同时覆盖真实池等待、真实 active/Lock、锁持有中返回 deadline、该自有 backend 实际结束、普通预算正向恢复、真实 `store.close()` 结束自有 backend，全部通过（.cache/g2-run196-25.log）。

## 最终运行（固定源码）

| 命令 | 结果 | 退出 | 清理 |
| --- | --- | --- | --- |
| node scripts/run-pg-tests.js tests/integration/pg-g2-serving.test.js tests/integration/pg-store-readiness.test.js | 25/25，0 fail/cancel/skip，25501.9422ms | 0 | 自有 embedded PG stopped，postgres 残留 0 |
| node scripts/run-pg-tests.js tests/integration/pg-datasource-security.test.js tests/integration/pg-store.test.js | 15/15，5710.9383ms | 0 | 自有 embedded PG stopped，postgres 残留 0 |
| node --test tests/server/datasource-fault.test.js tests/server/datasource-security-net.test.js | 26/26，21104.6577ms | 0 | 无 PG 资源 |

日志：.cache/g2-run196-25.log（最终 25 项）、.cache/g2-run196-inner2.log（同测试文件 20/20，含 196 正向恢复验证）、.cache/pg-190-targeted2.log、.cache/unit-190-datasource2.log、.cache/g2-run194-25-final.log（196 前一轮 25/25 23.8953042s）。

## 边界与未做

- 未改公共 Store 普通 `get`/普通事务语义、未改 G1 公共工具与取消 helper、未改迁移/DDL/包/CI/harness/fixture、未改依赖。
- 191 性能未做；189 已 5/5 未重跑；未重复全 unit/全默认 PG/UI 套件。
- 未清理任何未知资源、未杀未知进程、未提交/push/部署。
