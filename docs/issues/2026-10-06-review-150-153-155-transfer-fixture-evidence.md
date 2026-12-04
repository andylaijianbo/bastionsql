# Review 150 / 153 / 155 证据：正式迁移业务 fixture 独立准备

**日期**：2026-10-06　**Node**：v22.22.1　**PostgreSQL**：16.14（`scripts/run-pg-tests.js --embedded` 真实 embedded 集群）

**范围**：仅新增 `tests/store-transfer-fixture/` 与本证据 MD。所有生产、135/146/147、107 的 `scripts/store-tools`、`tests/store-tools`、`pg-store-transfer.test.js`、公共 runner/PG helper/harness、`package.json`/`package-lock.json`、CI 全部未改。**只能证明数据准备合法，不能替代 107 的正式迁移/恢复证明；G1 未验收。**

## 固定文件（冻结基准）

| 文件 | SHA256 |
|---|---|
| `tests/store-transfer-fixture/fixture.js` | `57AE8556D32CC437E8652EB8FD9D6BAD050EC1E8BC655FF47FC231C794EA5E37` |
| `tests/store-transfer-fixture/compare.js` | `45BB4C638F714AB706DE63CD779EB0BB20E45BE144098419111D75E4C1940ADC` |
| `tests/store-transfer-fixture/transfer-fixture.test.js` | `EAAAD4B590B048C8886E89FB3904CC1475F2D28F1E8229DA0A94099D9CDC3C7D` |

生产文件未随本任务变化（本任务未写入 `src/`）。

## 交付接口（供 107 引入）

入口：`require("./tests/store-transfer-fixture/fixture")`

| 导出 | 说明 |
|---|---|
| `buildTransferFixture(options)` | 构建 fixture，返回对象含 `close()`；失败时按自有归属收尾并把清理失败附到主要错误 |
| `withTransferFixture(options, run)` | 构建 → `run(fixture)` → 有界收尾；`run` 的主要错误保留，清理失败以 `fixtureCleanupErrors` 附加 |
| `closeTransferFixture(fixture)` | 与 `build`/`with` 共用同一归属记录的有界收尾；无归属记录时明确报错 |
| `compareSnapshots(expected, actual, { sourceCrypto, targetCrypto })` | 13 集合内容比较，返回 `{ equal, differences, reencryptedDatasources }` |
| `COLLECTIONS` / `HISTORY`(=120) / `TRANSFER_FIXTURE` / `ADMIN_ACTOR` / `REVIEWER_ACTOR` / `createAdminPool` | 常量与既有预算的 admin pool 工厂 |

`options`：`{ kind: "sqlite" | "postgres", schema?, sqliteFile?, secretKey, connection, history?, allowedHosts? }`
（`schema` 为 PG store schema；`connection` 为 `getTestPostgresConnection()` 结果；`secretKey` 为调用者传入的 source key。）

fixture 返回字段：`kind, store, server, url, sqliteFile, definition, consumerCredential, businessSchema, snapshot, expected, owned, close()`

`expected`（安全预期，不含 raw token/URL 密码）：`apiId, apiPath, dataSourceId, consumerId, accountId, reviewerId, candidateId, approvalId, bindingId, credentialId, releaseNo, businessSchema, businessRows, servedRows, liveInvocationId, counts`。

`compareSnapshots`：逐字段比较 13 集合；唯一允许差异是 `datasources.connectionEnc`，且仅当同时传入 `sourceCrypto`/`targetCrypto` 时，用真实解密内容比对通过后才接受，并在 `reencryptedDatasources` 报告。无 key、key 错、解密内容不一致一律算差异。

## 完成标准对照

| 标准 | 实现 |
|---|---|
| 真实 SQLite 正式源 | `kind:"sqlite"`，真实 WAL 文件 + 保持连接（`-wal` 存在）；账户/审计经服务方法，consumer/credential/binding 经真实管理 HTTP |
| 同一规范准备 PG 正式源 | `kind:"postgres"`，同一份 `constructFixture` 构造 |
| 真实业务 SQL | 业务表在本测试 PG 的随机自建 schema（`transfer_fixture_accounts`），`/svc` 真实 HTTP 调用返回业务行 |
| 13 集合完整 | 每集合均有可检验数据（propose/approve/activate、consumer、credential、binding、account/authorToken、invocation、audit、datasource ciphertext） |
| 两种历史 > 100 | invocations = 1 真实 + 120 受控历史；auditEvents > 120。受控历史标注 `channel:"fixture-history"`/`action:"transfer.fixture.history"`，不替代真实调用 |
| 摘要保留 | release/approval 绑定同一 `definitionHash`；credential 存 `tokenHash`；raw token 只在内存 `consumerCredential` |
| 敏感值不落盘/不打印 | snapshot 断言不含 raw consumer secret 与连接密码；模块不写日志与文件 |
| 归属与收尾 | 见下节 |

## 归属、有界收尾与幂等（153/155）

- 公开 `build`/`with`/`close` 共用同一份 `owned` 归属记录（`fixture.owned`），不再出现 `fixture.owned` 未定义。
- 只有**真实确认关闭**后才清空引用：server/store 关闭成功才置空；`pool.end()` 成功才置空；`DROP`/目录删除成功才置空。
- 关闭未确认时：不 DROP 业务 schema、不删 SQLite 目录（记录为可见失败），但仍结束 fixture 自身 admin pool。
- 重试：下一次 `close()` 在 server/store 确认后，用保留的 `connection` **重新获取自己的有界 admin 连接**，DROP 自己保留的 schema 并清空归属，再结束该连接；不把可恢复工作转交测试旁路。
- 外层预算沿用资源既有内限加余量：server 15s（内限 5s）、store 45s（内限 40s）、admin SQL 20s（server `statement_timeout` 15s）、`pool.end()` 15s。未放宽被测资源预算。
- HTTP：单一有引用总期限覆盖请求**与 response body**，届满主动 `AbortController.abort()` 自己的请求；计时器在 `finally` 释放，不遗留运行中的 fetch。

## 真实返回类型（155）

业务表 `balance` 是真正 PostgreSQL `numeric`，node-postgres 将其返回为**字符串**（`"1000"`/`"2000"`）。`expected.businessRows` 与 `servedRows` 都保留该真实字符串类型，不对实际输出做强转；迁移/恢复前后对比必须观察到同一类型。

## 新增验证（专用、私有）

| 项 | 覆盖 |
|---|---|
| PG 正式源 | 13 集合完整、两种历史 > 100、真实 HTTP 调用返回业务行、release/approval hash 一致、snapshot 无密钥 |
| SQLite 正式源 | 同上 + 真实 WAL 文件存在且连接保持 |
| 规范比较 | 相同内容相等；改动字段被检出 |
| 重加密例外 | 真实解密+重加密被接受并报告；无 key 被拒；错误 key 被拒 |
| 公开 build→close | 有界关闭后归属清空；重复 close 幂等 |
| 主要失败→清理 | `withTransferFixture` 中 body 抛 sentinel：sentinel 保留，资源仍全部关闭 |
| 未确认关闭→重试 | 真实关闭后注入一次失败：记录保留、SQLite 目录保留、admin pool 仍结束；重试后重新获取池、DROP schema、清空归属、删目录，并真实查询确认 schema 不存在 |

## 命令与结果

```
node scripts/run-pg-tests.js --embedded tests/store-transfer-fixture/transfer-fixture.test.js
```

**7/7 pass, 0 fail, 0 cancel, 0 skip**，8076.81 ms；embedded PG `stopped and temporary data removed`；无残留 child。日志 `.cache/review/deepseek-155-transfer-fixture-final.log`（新名）。

```text
ok 1 - a real PostgreSQL service fixture carries all 13 collections and serves a real invocation   1091.37 ms
ok 2 - a real SQLite service fixture keeps a live WAL source and serves a real invocation           938.17 ms
ok 3 - the normalized comparison accepts identical content and detects a changed field              996.59 ms
ok 4 - the comparison accepts only a real re-encryption and rejects a wrong key                    1245.81 ms
ok 5 - the public fixture closes its own resources and a repeated close is a no-op                  1123.19 ms
ok 6 - a primary body failure is preserved while the fixture still closes its resources              991.89 ms
ok 7 - an unconfirmed close keeps its record and the SQLite dir, and a retry completes              1075.91 ms
```

该文件位于默认 PG 枚举之外（默认 patterns 冻结），按路径显式运行；未跑全 unit / 默认 PG / UI。

## 失败历史（保留，未覆盖）

- `.cache/review/deepseek-150-transfer-fixture-final.log`：初稿 4/4 失败，真实调用 URL 缺 `/svc` 前缀（404）。
- `.cache/review/deepseek-150-transfer-fixture-final2.log`：`fixture.owned` 未定义导致清理失效、进程未自然退出；对应自有进程已按归属终止。
- `.cache/review/deepseek-153-transfer-fixture-final.log`：7 项 5 通过 2 失败，PG `numeric` 真实返回字符串而预期为数字；自然退出、自有 PG 停清。
- `.cache/review/deepseek-155-transfer-fixture-final.log`：本包冻结 7/7。

## 边界与遗留

- 本包不执行正式 migrate/restore，不宣称迁移或恢复成功；143 的整合证明仍由 107 完成。
- 未新增或放宽生产校验、字段权限、角色/团队授权；业务表与 store schema 都是本测试自建并只清理自己。
- 早期中断留下两个自有临时目录 `%TEMP%\dataapi-pg-test-vAPBYn`、`%TEMP%\dataapi-transfer-fixture-2VBOHk`；递归删除被本环境策略拒绝，未触碰，仅供 root 知悉。
- G1 未验收。
