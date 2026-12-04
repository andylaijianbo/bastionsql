# Review192 证据：readiness 默认版本断言使用 CODE_SCHEMA_VERSION

日期 2026-10-13。执行者同 190 的单一 DeepSeek V4.1 Flash，root 复审。该包为 192 的 readiness 断言缺口，不新增业务范围。

## 改动

tests/integration/pg-store-readiness.test.js（SHA256 dc6f368647da34b09a7ae3821eb74cba8d7c8ed69d4da4bc44ad359d9f124a8b，未再改动）：

- 导入正式 `CODE_SCHEMA_VERSION`（默认 registry 当前为 5，含追加的协调迁移）。
- 两处默认版本断言改用该常量：第 70 行 `assert.equal(await store.readSchemaVersion(), CODE_SCHEMA_VERSION)`、第 82 行删除未来记录后的同类断言。
- 第 158 行池队列项返回版本断言同样改用 `CODE_SCHEMA_VERSION`（原写死 1，即 b 日志的失败点）。
- 未来版本仍写死 99 并断言 `probeMigrated() === false` / `isMigrated() === false`；第二项测试仍使用显式 `[MIGRATIONS[0], slow]`、`codeSchemaVersion: 2`，返回版本 2，原意不变。
- 未减少断言、未延长时限、未 skip、未改 harness 或生产代码。生产代码在该检查点无改动。

## 保留的失败记录

.cache/g2-run190b.log：合并 25 项 24/25，`not ok 23 - readSchemaVersion waits in the pool queue instead of bypassing it`，`Expected values to be strictly equal: 5 !== 1`，location tests/integration/pg-store-readiness.test.js:121。该失败保留，未删除。

## 实际运行

| 命令 | 结果 | 退出 | 清理 |
| --- | --- | --- | --- |
| node scripts/run-pg-tests.js tests/integration/pg-g2-serving.test.js tests/integration/pg-store-readiness.test.js | 25/25，0 fail/cancel/skip，25501.9422ms；其中 readiness 5 项全部通过（ok 21–25） | 0 | 自有 embedded PG stopped，postgres 残留 0 |

readiness 通过的 5 项：ok 21 读取真实记录版本、ok 22 ready 前/close 后拒绝且不借连接、ok 23 池队列等待而非绕过（原失败项）、ok 24 对已握手但静默的服务端有界、ok 25 close 期间在途探针被中止且不报版本。日志 .cache/g2-run196-25.log；运行前后五个目标源码 SHA256 相同（见 190 证据表）。

## 边界

- 只改该测试文件的默认版本断言；未来版本、readiness=false 与显式自定义迁移版本 2 的语义保持不变。
- 未提交/push/部署，未清理未知资源，未重跑全 unit / 全默认 PG / UI 套件。
