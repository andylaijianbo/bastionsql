# Review180/181 实施证据：比较语义与保留期配置修正后完整 main 通过

**日期**：2026-10-12　**实施**：DeepSeek V4.1 Flash（high，单一实施者，无 spawn）
**授权**：180（比较语义+拒绝文案）、181（私有 openService 保留期配置）

## 改动清单（严格限定）

1. `tests/store-transfer-fixture/compare.js`：`sameValue` 改为不依赖键顺序的递归内容比较；忽略对象键**顺序**，保留键集、全部值、数组顺序/长度、类型区别。`undefined` 与 `null` **不再互相等同**（原实现依赖 `JSON.stringify` 丢弃 `undefined` 属性，二者本就不同）。`compareSnapshots` 第一项字段循环新增 `hasOwnProperty` 检查：expected 显式字段（含显式 `null`）在 actual 缺失时报告 `missing in actual`；extra 字段仍报告 `unexpected field in actual`。`datasources.connectionEnc` 规则不变（仅实际两 key 解密同内容才接受）。
2. `tests/store-transfer-fixture/compare.test.js`（新增，小型确定性 JSON，无 DB/无资源框架）：7 项覆盖键序相等、真实值变化、数字与字符串、数组重排/长度、嵌套键缺失/额外、`undefined`/`null` 不混同与缺失显式 `null` 字段、密文两 key 规则。
3. `tests/integration/pg-store-transfer.test.js`：仅把已存在备份拒绝文案断言改为匹配当前真实 CLI：`/refusing to overwrite the existing file given by --out/`；保留非零退出与 dump 逐字节 hash 不变检查。
4. `tests/store-transfer-integration/helpers.js`：`openService` 构造测试服务时加合法配置 `config: { retention: { invocationsDays: 0, auditEventsDays: 0 } }` 与 `retentionIntervalMs: 0`（0 禁用对应保留删除，同时关闭周期调度）。原因：fixture 受控历史固定 2026-01-01 已过期，服务启动的 initial purge 会删除它（仅设 interval 0 不能停 initial purge）。不改生产保留算法、不改 fixture 历史、不改 122 断言。

未改：全部工具（176/179 冻结 9 文件）、`fixture.js`/`transfer-fixture.test.js`、private `ledger-cleanup.test.js`/`worker-gate.js`、生产、shared PG helpers/harness、runner、package/lock/CI。

## 固定 hash（SHA256）

| 文件 | SHA256 |
|---|---|
| `tests/integration/pg-store-transfer.test.js` | `B58DECBF714D48FA6651738B97ABDF9A29EACE0990D912286D670E45FA6433C3` |
| `tests/store-transfer-fixture/compare.js` | `03156488CB15EA03424BEA508CF2C4E48ED4F7CE85E33F66D13FC0FF78D0456E` |
| `tests/store-transfer-fixture/compare.test.js` | `D2F5A7CDD0BF74694347B5ECF8C73203B29B510ED53E2DD2234328838CC06CE0` |
| `tests/store-transfer-integration/helpers.js` | `AB0D12AD9022F824C7ADF3BE00FDA37D86256072DCD56938D7A218655B228107` |

## 小型比较回归

`node --test tests/store-transfer-fixture/compare.test.js`：`tests 7 / pass 7 / fail 0 / cancelled 0 / skipped 0`，`173.4407ms`，exit 0。root 独立同一包 7/7、208.8337ms、exit 0。仅证明比较规则，不代替真实密码学两 key 验证（由完整 main 承担）。

## 180 完整 main（保留真实失败）

日志 `.cache/review/deepseek-180-full-transfer.log`：5 项 3pass/2fail、0 cancel/skip、`43297.4275ms`、自然 exit 1、自有 PG 停清。此时键序与拒绝文案已越过；新失败为同 key/恢复后真实服务的 `invocations` 期望 122 实际 2（init purge 删除 120 条 2026-01-01 受控历史）。root 据此写 181。

## 181 完整 main（新日志，一次）

- 日志：`.cache/review/deepseek-181-full-transfer.log`
- 命令：`node scripts/run-pg-tests.js --embedded tests/integration/pg-store-transfer.test.js`
- 结果：`tests 5 / pass 5 / fail 0 / cancelled 0 / skipped 0 / todo 0`，`duration_ms 44090.1398`，自然 exit **0**。
  - 同 key/异 key 13 集合全字段 + 实际解密；同 key 迁移后真实服务原 consumer 凭据真实 HTTP SQL 调用并新增 1 条调用记录；
  - PG 源经公共 backup→新空库 restore，全部 Store 内容/业务数据及真实新服务调用；
  - 错 key/future/nonempty/deadline/真实 worker SIGINT/坏 dump 负向与资源归属收尾全绿。
- 自有嵌入 PostgreSQL 16.14 已 stop、临时数据移除（运行后 `postgres` 进程 0）；本次未新增 `dataapi-xfer-private-*` 目录；两个 2026-10-06 旧目录未动。
- 冻结文件 before/after（`.cache/review/deepseek-181-files-before.json` / `-after.json`）逐字相同。

## 状态

完整 main 在固定源码下 5/5 真实通过；是否接受 G1 由 root 独立验收与 147 最终门槛决定，不由本包宣称。无 global 安装、无 commit/push/deploy；未运行 unit/defaultPG/UI；G2–G6 原范围保留。
