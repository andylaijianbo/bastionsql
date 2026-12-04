# Review175 实施证据：私有关闭验证不再绕过失败保留

**日期**：2026-10-12　**实施**：DeepSeek V4.1 Flash（单一实施者，无 spawn）　**Node**：v22.22.1

**范围**：`tests/store-transfer-integration/**`（`ledger-cleanup.test.js` 重写、`helpers.js` 回退到 172 记录版本）、本证据。main 已补的 ledger 接线保持（`tests/integration/pg-store-transfer.test.js` 未再改）。工具 174、已接受 fixture、生产、shared PG helpers/harness、runner/package/lock/CI 未改。无 global 安装、无 commit/push/deploy。

## 针对 175 的修订

1. **删除无条件 finally 目录删除**。全部测试目录只由 ledger 在**真实关闭确认**后删除；测试不再 `fs.rmSync` 绕过。不可确认的资源保留准确归属与失败，不为零残留表面结果删目录。
2. **真实 checkout client 在取得当刻进入用例记录**，用 `withCheckedOutClient` 的 `finally` 真实 `release`，任何 query/断言失败都释放；`release` 失败作为独立错误与主错误并存，不覆盖主错误身份。
3. **未确认验证用真实操作 promise 恢复确认**：Pool 用例真实 `end()` 超预算 pending（目录保留、错误按对象断言），`release` 后重试观察**同一个缓存 end** 并确认（断言真实 `end` 只发起 1 次），再由 ledger 删目录。服务器用例第一次 close 在真实关闭后受控报告失败，重试观察真实关闭并确认，再由 ledger 删目录。不用 listening/totalCount 等统计字段假定关闭成功。
4. **不再按 resource 放行**。`runWithCleanup` 只放行 body 已真实断言的**确切错误对象**（`control.expect`）；任何其它新增收尾错误一律使测试失败。原 `helpers.js` 的 `.resource` 元数据已回退，helpers 恢复到先前记录版本（hash 与 172 私有 helpers 记录一致）。
5. **新增两个真实负向**：
   - 主断言在 client release **之前**失败：`finally` 仍真实 release，pool 真实 `end` 一次并确认，主错误对象身份保持（`thrown === marker`），目录由 ledger 删除。
   - 只在最终收尾出现、从未断言的错误：`runWithCleanup` 必须 `reject`（`AggregateError`，携带精确记录错误对象），不得绿色；随后解除受控故障、真实重试确认，再由 ledger 删目录。

## 固定 hash（SHA256）

| 文件 | SHA256 |
|---|---|
| `tests/integration/pg-store-transfer.test.js`（本包未再改） | `7B5CCE862545A5F7DA43783FF47A172945D3DAE320FF7C0412E98C453BDC10F9` |
| `tests/store-transfer-integration/helpers.js`（回退到 172 版本） | `A73CAB4C295A2286838D89013A53416B5749E0BBBC45E2BCBECD96BC2FB0D176` |
| `tests/store-transfer-integration/ledger-cleanup.test.js` | `56E847960AA611AC56C48C5AE9AFCC353F18172A703842460587F25FA281CA3C` |

## 实际运行结果（新名日志，保留旧日志）

日志：`.cache/review/deepseek-175-ledger-cleanup.log`
命令：`node scripts/run-pg-tests.js tests/store-transfer-integration/ledger-cleanup.test.js`

- 真实嵌入 PostgreSQL 16.14，`tests 5 / pass 5 / fail 0 / cancelled 0 / skipped 0 / todo 0`，`duration_ms 2071.2855`。
- 自然 exit code **0**；自有嵌入 PG 已停止且临时数据移除。
- 运行后未新增任何私有临时目录；仅剩 2026-10-06 旧失败留下的 `dataapi-xfer-private-ledger-pool-3i1IAx`、`...-ledger-schema-WeIzue`（非本次产生，未动）。
- 旧 173 绿日志（`.cache/review/deepseek-173-ledger-cleanup.log`）与 167/170 失败记录均未覆盖。

## main 加载校验（未执行正式用例）

- `node --check`：ledger-cleanup、helpers 通过。
- 仅加载不执行：假 URL + `--test-name-pattern=__load_only_no_match__` 载入 `pg-store-transfer.test.js`，`pass 1 / fail 0`，无测试体执行、无 DB 连接。
- **未运行**正式完整 main / unit / default PG / UI：等待 root 确认工具固定。

## 未解除阻塞

工具 174 真实 SQL 期限与操作中取消仍 `0 pass / 2 fail`（cancel request exceeded its deadline），工具冻结，**G1 未通过**。本次 5/5 仅为私有 ledger 失败/收尾路径证据；main 已补 ledger 接口与全 13 集合/WAL/真实新服务/源不变要求保持。全部 G0–G6 目标保持，企业/业务/真实部署决策最后。
