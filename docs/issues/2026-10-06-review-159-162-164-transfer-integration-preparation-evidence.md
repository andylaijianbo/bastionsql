# Review 159 / 162 / 164 证据：正式迁移恢复主验证（准备就绪，未运行）

**日期**：2026-10-06　**Node**：v22.22.1

**范围**：仅 `tests/integration/pg-store-transfer.test.js` 与新增 `tests/store-transfer-integration/`（helpers + signal-gate）与本证据 MD。`scripts/store-tools`、`tests/store-tools`（含共用 `helpers/store-tools.js`）、公共 `scripts/lib/pg-backup-tools.js` 及其测试（原 107）、已接受的 `tests/store-transfer-fixture/`、全部生产、135/146、package/lock/CI 只读引用，未改。**本文件只证明主验证实现就绪；正式整包按 root 指示等待 158 TLS 与 161/163 工具统一冻结后运行，尚未运行，G1 未验收。**

## 固定文件（准备态哈希，最终运行前可能随复审更新）

| 文件 | SHA256 |
|---|---|
| `tests/integration/pg-store-transfer.test.js` | `0CFCEC6E3AA5147ED06E5B69E89916EF6553C2F06F64E7910BA4D4DC1D66F4ED` |
| `tests/store-transfer-integration/helpers.js` | `3EE1B18831D3320C488DA11042A52470662F11C5ABAD51A13CEC480E1BA54D92` |
| `tests/store-transfer-integration/signal-gate.js` | `DC05CCFDE183F5F800BEEC2441D69CC6E1C88D23777EAB8C91EF6DCF2F6F90C5` |

## 覆盖（原 143/147 不缩减）

1. **SQLite 正式源（同 key + 异 key）**：用已接受 157 fixture 构造实时 WAL 正式源（13 集合、>100 audit/invocation）。公共 `migrate` 两次：同 key（不传 source key，密文逐字节保留）与异 key（显式重加密）。目标 13 集合逐字段比较，仅 `datasources.connectionEnc` 允许不同且必须**真实解密**内容一致；迁移后全新真实服务用**原消费凭据**实际 HTTP SQL 调用，结果与源一致并新增一条调用历史。源 db/WAL 前后哈希不变。
2. **PG 正式源备份/恢复**：公开 `backup` 产真实 custom dump → 全新空 DB 在**构造任何 Store 之前**公开 `restore` → 新服务完整 13 集合比较（同 key，密文保留）+ 重指向数据源后实际业务 HTTP SQL 调用。源完整 13 集合快照与**完整业务数据**（全列全行，非行数）均不变。
3. **负向（真实路径）**：错 source key、错 target key、未来 schema 版本、目标非空、已有备份不覆盖、坏 dump、取消、总期限到期；拒绝后无半导入/半恢复、源保持、新服务与原关系原凭据仍可读。

## 162 收尾修订

- **统一归属 ledger**：`createLedger` 同时登记 server/store/自定义 closer/database/tempDir。引用**只有真实关闭确认后才清除**；失败 closer 保留在列表里可重试，不再 `splice` 丢弃。
- **未确认关闭影响整体保留决定**：任一 server/store/自定义 closer 未确认时，ledger 不 DROP database、不删目录，并把 `unconfirmed` 与 `notes` 附加到主要错误。
- **target 当刻登记**：`withTarget` 里 store 由 `ledger.store(...)` 登记，服务由 `openService(ledger, ...)` 在 **listen 之前**登记；主断言失败后仍先跑局部 close 再 rethrow，清理失败已进入 ledger 结果，不再出现“finally 之后判断失效”。
- **openService listen 失败**：`createStudioServer` 后 `listen` 抛错时，有界关闭自己创建的 server；主要 listen 失败与 close 失败并存。
- **SQLite holder**：`withSqliteHolder` 对 `ROLLBACK` 与 `close` **各自**观察，任一失败都不空 catch，也不替换主要业务错误。

## 164 WAL 负向真实阻塞

- 正面迁移继续使用**实时 WAL** 正式源，不因负向而弱化。
- 期限/取消负向改用**独立、合法、全内容的 rollback-journal 源**（`makeSqliteSource` 会 `wal_checkpoint(TRUNCATE)` + `journal_mode=DELETE`），Native `BEGIN EXCLUSIVE` 对读者是真实阻塞；不假称 WAL 写锁阻塞 reader。
- **不再盲等 800ms**：`exportTempDirs()/waitForExportPhase()` 观察真实 store-tools 导出的私有目录 `dataapi-store-tools-export-*` 出现，证明 CLI 已进入 export 阶段、且尚未写 target；随后才写 gate 文件，由 `signal-gate.js` preload 触发真实 `process.emit("SIGINT")`（CLI 自身真实 handler，不伪造 cancel）。
- 断言的证据链：进入 export 阶段（目录出现）→ target 无任何表 → 触发信号/等预算到期 → 非零退出且 `timedOut`/`cancelled` → child 真实 close → 无半导入 → 源内容哈希不变。

## 结构与内容比较口径（162 末尾补强）

- 坏 dump/非空拒绝不再只看表数量：`userObjectInventory()` 采集**完整用户对象清单**（schema、各 relkind 关系、`pg_proc` routine 及其 identity args、`typrelid=0` 用户类型、非默认 extension，准确排除 `pg_catalog`/`information_schema`/`pg_temp*`/`pg_toast*`），拒绝前后**逐项 deepEqual**。
- 源不变不只行数：完整 13 集合 snapshot `deepEqual` + 业务表**全列全行** `deepEqual`。

## 预算

- 沿用既有规范：server close 外层 30s（内限 5s）、store close 外层 45s（内限 40s）、admin SQL 20s（server `statement_timeout` 15s / `lock_timeout` 5s）、`pool.end()` 15s、HTTP 30s 单引用总期限（含响应体，届满 `AbortController.abort()`）。fixture 自定义 closer 外层 120s（其内部为多个既有预算之和）。
- 未放宽任何工具预算；负向未用 expect 值/timeout 造绿。

## 状态

- **未运行正式整包**；仅做过 `node --check` 与“按名过滤全 skip”的加载验证（本地假 URL，无外部连接），无残留进程/临时目录。
- 待 root 通知 158 TLS 与 161/163 工具统一冻结后，一次新名真实专用整包运行并交证据。
- G1 未验收；143 完整迁移/恢复仍以正式运行为准。
