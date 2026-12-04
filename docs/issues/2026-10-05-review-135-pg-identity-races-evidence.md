# Review 135 证据：真实 PG 首次管理员 / 最后管理员并发验收

**日期**：2026-10-05　**Node**：v22.22.1　**PostgreSQL**：16.14（`scripts/run-pg-tests.js --embedded` 真实 embedded 集群）

**范围**：仅新增 `tests/integration/pg-identity-races.test.js`、`tests/integration/helpers/identity-race-preload.js` 与本证据 MD。生产源码、既有测试、共用 PG helper/harness/runner、`package.json`/`package-lock.json` 全部未改。未改 129 jobs 枚举、未跑全 unit/默认 PG/UI 重复。**不声称 G1 通过。**

## 固定文件（冻结基准）

| 文件 | SHA256 |
|---|---|
| `tests/integration/pg-identity-races.test.js` | `C075AEB115EBA696AD3EF2E4C85B99E80AB5A775DCF42276170298969718C3AE` |
| `tests/integration/helpers/identity-race-preload.js` | `41B84BDB691A4AF67837669EE9E92371B8E25CB079579578977A8D3396DE3D4D` |

复用但未改动的外部 helper：`tests/integration/helpers/postgres.js`、`scripts/run-pg-tests.js`、`scripts/lib/test-selection.js`。

## 开工前定义的完成标准

1. 同一空 PG/schema 上两个不同真实 CLI 同时 bootstrap：只一个成功，数据库只有一个初始 admin、对应唯一 token、唯一成功 bootstrap 审计；输家不打印 token、无部分记录，两个 child 真实自然 close。
2. 两个真实独立 PG-backed Store/服务并发降权（去掉 `platform-admin`），只一个成功，最终至少一位 active platform-admin，失败分支无审计/部分修改。
3. 同上并发停用：只一个成功，最终至少一位 active platform-admin，失败分支不撤销存活 admin 的 token、无审计/部分修改。
4. 屏障与操作均有独立有界预算；失败 finally 先释放 gate、只终止自有 child 并等真实 close、关自有 Store、再 drop 自有 schema；收尾错误不吞。
5. 不新增身份功能，不提前集成 G3；随机自有 schema 与临时目录，不使用 memory/模拟 PG。

## 覆盖的真实路径

| 场景 | 真实入口 | 同步点 | 并发后的核验 |
|---|---|---|---|
| CLI 首 admin | 两个真实 `node src/cli/bin.js server bootstrap --config <yaml> --json --admin race-admin-{a,b}` 进程 | 测试侧 `identity-race-preload.js` 包裹真实 `instance.identity.bootstrapAdmin`，两侧 ready 标记齐备后由父进程原子放置 gate 文件释放；被包裹方法原样执行 | 退出码、stdout/stderr、`accounts`/`author_tokens`/`audit_events` 计数与归属 |
| 跨 Store 降权 | 两个独立 `createPostgresStore` + 各自 `createIdentityService`，`updateAccount(id, {roles:[developer-owner]})` | 同一 schema 的 `pg_advisory_xact_lock` 序列化 | 恰好一个 fulfilled、一个 `SQLAPI_FORBIDDEN`；最终 active platform-admin 数 |
| 跨 Store 停用 | 同上，`updateAccount(id, {status:'disabled'})` | 同上 | 上者 + 胜者 token 全撤销、败者 token 保持 |

CLI 子进程由 spawn 即观察真实 `close`（三路 stdio 全关）；未用 `exitCode`/`signalCode` 推断 close。屏障预算 `DATAAPI_RACE_GATE_MS=60000`，ready/exit/cleanup 各自独立有界；gate 超时会在子进程写下 `*.gate-timeout` 标记，测试据此判失败，不会让 gate 无限等待。

## 命令与结果

| 命令 | 结果 | 自然退出/清理 |
|---|---|---|
| `node scripts/run-pg-tests.js --embedded tests/integration/pg-identity-races.test.js` | **3/3 pass, 0 fail, 0 skip**，2301.74 ms | embedded PG 自真实停止并删除临时数据；三个自有 schema 全部 drop；日志 `.cache/review/deepseek-135-identity-races.log` |

三项实测（末次运行，源已冻结）：

```text
ok 1 - two real CLI bootstraps racing on an empty schema create exactly one initial admin   1096.18 ms
ok 2 - two independent stores racing to demote the last two admins demote exactly one         491.39 ms
ok 3 - two independent stores racing to disable the last two admins disable exactly one       472.62 ms
# tests 3  # pass 3  # fail 0
```

## 断言要点

**CLI 首 admin（4 项以上硬断言）**

- 两个 ready 标记的 PID 必须不同，证明是两个真实进程；两个 `*.entered` 标记存在，证明都进入真实 `bootstrapAdmin`；无 `*.gate-timeout`。
- 恰好一个退出码 0 且返回 `dpat_` 前缀真实 token；另一个 `SQLAPI_FORBIDDEN`，且不留 `rawToken`、不打印 `dpat_`、不打印 `postgresql://`、不打印密码。
- `accounts` 恰好 1 行（胜者 id、`platform-admin`、`active`）；`author_tokens` 恰好 1 行且归属胜者、未撤销；`account.bootstrap` 审计恰好 1 行；`account.create` 审计 0 行。
- 两个 child `signal` 均为 null，即自然 close 而非被信号终止。

**跨 Store 降权/停用**

- 两个并发操作恰好一个 fulfilled、一个 `SQLAPI_FORBIDDEN`（既非“都成功”也非“都失败”）；两次都失败时断言不通过，不把任意失败当保护。
- 降权：最终恰好 1 位 active platform-admin；败者仍持 `platform-admin` 且 active；`account.update` 审计恰好 1 行且 target 为胜者。
- 停用：最终恰好 1 位 active platform-admin；胜者名下 token 全部 `revokedAt != null`；败者 token 保持未撤销；`account.update` 审计恰好 1 行。

## 边界（如实声明）

- 屏障只包裹真实 `bootstrapAdmin` 入口用于同步，原方法、原 PG 事务与全局 advisory lock 真实执行；生产无 `DATAAPI_TEST` 开关，未替换数据库结果。
- 并发窗口由屏障对齐到“即将进入真实 bootstrap/updateAccount”；事务内检查发生在持 advisory lock 之后，故末位管理员竞争必然串行化。
- CLI 与 service 两族用不同随机 schema（`dataapi_race_boot_*`、`dataapi_race_demote_*`、`dataapi_race_disable_*`）；只清理本次自建 schema、临时目录与自有 child。
- 本包未接 config/HTTP 之外的 107 迁移，未承担 106 最终回归；G1 未宣称完成。

## 结论

Review 135 要求的三项真实 PG 并发验收（CLI 首次管理员、跨 Store 降权最后两位 admin、跨 Store 停用最后两位 admin）已实现并在真实 PG 上全部通过，未发现需要扩范围的生产缺陷。源码测试冻结，交由 root 纳管与最终默认入口验证。

## 后续（review-138 / 140）

本文件记录的测试文件哈希是 review-135 首次交付时的版本。该文件随后按 review-138 / 140 做了有界收尾与 error/close 分开观察的修订，当前冻结哈希与结论见 `docs/issues/2026-10-06-review-138-140-identity-races-evidence.md`；135 的三项功能门槛在该修订中原样保留。
