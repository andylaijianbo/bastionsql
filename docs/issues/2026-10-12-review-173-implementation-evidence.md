# Review173 实施证据：恢复私有关闭验证与 main ledger 接入

**日期**：2026-10-12　**实施**：DeepSeek V4.1 Flash（单一实施者，无 spawn）　**Node**：v22.22.1

**范围（仅允许文件）**：`tests/integration/pg-store-transfer.test.js`、`tests/store-transfer-integration/**`、本证据。
未改：生产、`scripts/**` 全部工具、已接受 `tests/store-transfer-fixture/**`、共享 PG/store-tools helpers/harness、runner、`package.json`/lock、CI。无 global 安装、无 commit/push/deploy。

## 改动

1. **恢复 `tests/store-transfer-integration/ledger-cleanup.test.js`（原缺失）**，4 项全部用真实资源：
   - 真实 HTTP server：第一次 close 在**真实关闭之后**受控报告失败（目录被保留），第二次 close 观察真实关闭并确认，目录随后被 ledger 删除；历史错误按**对象引用**记录，不被最终收尾忽略。
   - 真实 server 永久无法确认关闭：目录必须保留，收尾不隐藏该错误（该错误以精确 resource 引用登记）。
   - 真实 PostgreSQL pool：真实 checkout 一个 client，使真实 `end()` 超预算仍 pending，目录保留；`release` 后重试观察**同一个缓存 end** 并确认（断言 pool 真实 `end` 只发起 1 次）。
   - 真实 schema：用 `pg_namespace` 证明 CREATE 后**真实存在**，管理 pool 未确认时保留，确认后由 ledger 真实 DROP，再用 `pg_namespace` 证明**已不存在**。
   - `runWithCleanup` 在 `finally` 等价路径总是执行 ledger 收尾；只有 body 已断言的精确历史错误对象或被 `control.keep` 的精确 resource 可保留，**任何其它新增收尾错误都使测试失败**；主断言失败保持原错误身份并附上新收尾错误。不以 `isConfirmed`、message 匹配或总个数忽略错误。
2. **`tests/store-transfer-integration/helpers.js`**：ledger 的 closeServer/closeStore/closePool/closeClosable/custom 失败错误附带精确 `.resource` 引用（仅供私有用例按对象身份归属，不改变任何关闭语义）。
3. **`tests/integration/pg-store-transfer.test.js`**：逐项核对所有实际调用，全部传入**本次** ledger：
   - `createDatabase`（原 4 处全部传入）。
   - `businessRows`、`userObjectInventory`（全部传入）。
   - `tableNames`（wrong key×2、future version、budget、cancel×2，原来全部未传，已补）。
   - `withAdminPool`（future-version 建表池、negative 源 seed 池，原来未传，已补）。
   - `createRollbackJournalSource`（budget、cancel 两处，原来未传，已补 `ledger`，SQLite store/quiesce 在创建当刻登记）。

## 固定 hash（SHA256）

| 文件 | SHA256 |
|---|---|
| `tests/integration/pg-store-transfer.test.js` | `7B5CCE862545A5F7DA43783FF47A172945D3DAE320FF7C0412E98C453BDC10F9` |
| `tests/store-transfer-integration/helpers.js` | `EEBF456F4BFC48718F7C136ED0C850E19348DD766EA2D2381A11523F9CBA4204` |
| `tests/store-transfer-integration/ledger-cleanup.test.js` | `C250157634C6A18E1E15B730826A42640184D9FA6563DBC87DA18F6573E760BB` |
| `tests/store-transfer-integration/worker-gate.js`（未改） | `10E59E1D47E613E35966702238B3C18AB59E66C5377F51652068ABB006D0D1D5` |

## 实际运行结果（新名日志，未覆盖历史）

日志：`.cache/review/deepseek-173-ledger-cleanup.log`
命令：`node scripts/run-pg-tests.js tests/store-transfer-integration/ledger-cleanup.test.js`

- 真实嵌入 PostgreSQL 16.14，`tests 4 / pass 4 / fail 0 / cancelled 0 / skipped 0 / todo 0`，`duration_ms 8370.1637`。
- 自然 exit code **0**；自有嵌入 PG 已停止且临时数据移除。
- 运行后仅剩 2026-10-06 旧失败留下的 `dataapi-xfer-private-ledger-pool-3i1IAx`、`dataapi-xfer-private-ledger-schema-WeIzue`（非本次产生，未动）。本次运行未新增任何私有临时目录。

## main 加载校验（未执行正式用例）

- `node --check`：三个文件全部通过。
- 仅加载不执行：以假 URL + `--test-name-pattern=__load_only_no_match__` 载入 `pg-store-transfer.test.js`，`pass 1 / fail 0`、无测试体执行、无 DB 连接；确认 main 调用点接线无加载期错误。
- **未运行**正式完整 main / unit / default PG / UI：按 173，等待 root 确认工具固定后才运行。

## 未解除阻塞

root 已核对工具 10-06 `root-169-inflight-current.log`：`0 pass / 2 fail`、0 cancel/skip、`50890.256ms`、cancel request exceeded its deadline。工具仍冻结，**G1 未通过**；本次 4/4 仅为恢复后的私有 ledger 路径证据。全部 G0–G6 可实现范围保持，企业/业务/真实部署决策最后。
