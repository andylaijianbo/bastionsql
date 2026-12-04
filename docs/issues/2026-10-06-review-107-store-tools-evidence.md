# Review 107/134/139/142/145 证据：store-tools 与备份公共 helper

**日期**：2026-10-06　**Node**：v22.22.1（`node:sqlite` 实验特性）　**PG**：embedded-postgres 16.14（随机端口、loopback、随机临时目录）

**范围**：`scripts/lib/pg-backup-tools.js`（仅 review-145 授权范围）、`tests/pg-backup-tools/pg-backup-tools.test.js`、新增 `scripts/store-tools/`、`tests/store-tools/`、中文操作说明与 ADR0026 迁移恢复部分、本证据。生产 Store/config/CLI/服务/135 检查/package/lock/CI 未改。

**不声称**：G1 阶段通过；正式 `tests/integration/pg-store-transfer.test.js` 的 143 版实现（含 150 私有 fixture 接口）尚未由我引入，本文件不把它计入完成。

## 1. 结论

- 只读 SQLite 完整导出运行在**专属 Node 子进程**里；父进程从 spawn 起分别记录 `error` 与真实 `close`，只有一个绝对 close grace，终止只做一次且不带 `/t`，未确认 close 一律失败并保留目录。
- 迁移顺序：参数 → 源哈希（子进程内）→ 导出 → 快照校验 → 密钥检验/重加密 → 目标 Store → 整批 import → 有界关闭 → 清理；每个新副作用前重新检查取消与剩余预算，取消后不开始导入。
- 连接与密钥只以 env 变量**名**引用；未知参数、未知命令、非法预算、非法 schema、缺失变量都不回显任意输入（含 `review139_TEST_SECRET_MARKER` 复现命令）。
- backup/restore 两种工具来源：缓存模式只**校验**已准备的 EDB 16.11（不重下、不解压），本地模式用显式 `--pg-dump/--pg-restore`（平台正确文件名 + 真实 `--version`，同主版本 ≥16）。
- review-145 授权范围内，公共 helper 现在返回真实 `closeConfirmed`：`runCommand` 分别观察 error/close、超时与取消在同一段 close grace 内等待真实 close；`terminateChild` 去掉 `/t` 并确认 killer 的真实 close；checksum 带 AbortSignal 且超时/取消报失败（真 403 仍 `available:false`）；prepare 有贯穿的总 deadline，extraction 传取消，staging 只在相关 child 真实 close 后清理，lock 只释放自己仍持有的那个。

## 2. 冻结哈希（152/154/156 后最终）

| 文件 | SHA256 |
|---|---|
| `scripts/lib/pg-backup-tools.js` | `8470B3D5363571CFA0179455F2E5198CC99BE6880DE3B27A90FF5DABBB86993B` |
| `tests/pg-backup-tools/pg-backup-tools.test.js` | `A2814A4015989C3E1D49B2B74DDFE5C7747D6C07391BC1303A9F2A6720FD7562` |
| `scripts/store-tools/lib/pg-url.js` | `4C66F922DEFF84C1E6045A558441A5B083AC91980D30C654987785493B7502D3` |
| `scripts/store-tools/lib/commands.js` | `CDF6A365FCE9538304FBB06E41EDAE83178775EF6D5EC12164595F8F0DAB946C` |
| `tests/store-tools/store-tools-negatives.test.js` | `11D12780A4FAB7F8A9105F37A4E9E25C9643EF352AE95B5FED4D569EB9FB207D` |
| `tests/store-tools/helpers/store-tools.js` | `234F56EB061C9B27C9531BD55BC66E81DB3CBC071281D967B5F1663D38BDA77E` |

### 更早一轮（145/151，保留）

| 文件 | SHA256 |
|---|---|
| `scripts/lib/pg-backup-tools.js`（review-151 后） | `7754FB9D70341C3E9E4891E3CE69DFAD29A8C0DEEA4F976F740A493908EF1702` |
| `tests/pg-backup-tools/pg-backup-tools.test.js`（review-151 后） | `C4B9AB2C8B4816EF53796AF22D1351767603E3E6377844997914703C105995FA` |
| `scripts/store-tools/store-tools.js` | `E3B34DEF0F324EB8A7DC147ACEA2C561A226C48653269EC591D1EAD6714B9E0F` |
| `scripts/store-tools/lib/commands.js` | `F7087327DE34545272C237647AA7F240A08CBBE33FD33DD4E809DD6662821C86` |
| `scripts/store-tools/lib/support.js` | `45E98F2173BA5803F3F07712ED0685EC081AB0FBB81961EFBC9326790E6AD23A` |
| `scripts/store-tools/lib/isolated-export.js` | `B4E0EA3B13A353C615D58FD4251DB5FA3CC26D78FC270658A4C7583DCE8142F8` |
| `scripts/store-tools/export-worker.js` | `2A18586144CB568CC9C24125C26A8E9B58458A14881DFF4B5A97983B0904EF56` |
| `scripts/store-tools/prepare-worker.js` | `1B1C6A292B6534D9D47EE9135B420CEC4237EE8CF0D2973C9902DC5DDFD60C1C` |
| `tests/store-tools/store-tools-negatives.test.js`（含本地客户端负向） | `51D5E7E8DBD682BFB50821ED65756E27FD62C247671FC58D8560CB8FFA4FA2A8` |
| `tests/store-tools/helpers/store-tools.js` | `6B751EC3F16A139F543C4E73BD4DB261E34E856FAC8A570C0716D69486FDA8EE` |
| `tests/store-tools/helpers/signal-inject.js` | `F6FAAE1478A9D2806DE9DD2FD54A31A34A34EB097E35E8C1EDC9333132E87E03` |
| `docs/store-tools-migrate-backup-restore.md` | `1EEE800EE7597A4E342CB83252E3C0D2527F5921F7D0DE6C704BA13DE323E412` |
| `docs/adr/0026-postgresql-production-store.md` | `B77243460B8A3B33D559E800A13DC9880D22AE1F7D8E87E217C2597FB17551A5` |

## 3. 本轮实跑（各一次，日志分开保留）

| # | 命令 | 结果 | 日志 |
|---|---|---|---|
| 1 | helper 整包（152/154/156 后） | **28 tests / 28 pass / 0 fail / 0 cancelled / 0 skipped**，自然 20977.88ms，exit 0；PG 16.14 停清 | `.cache/review/deepseek-156b-pg-backup-tools-final.log` |
| 2 | store-tools 定向负向（152/154/156 后） | **13 tests / 13 pass / 0 fail / 0 cancelled / 0 skipped**，自然 32121.55ms，exit 0；PG 停清 | `.cache/review/deepseek-156b-store-tools-negatives-final.log` |

中间过程日志（保留）：`deepseek-152-pg-backup-tools-final.log`（26/26）、`deepseek-152-store-tools-negatives-final.log`（12/13，`pg_toast` 误计 80 是测试查询缺陷，不是恢复半结构）、`deepseek-152-store-tools-negatives-final2.log`（13/13）、`deepseek-151-pg-backup-tools-final.log`（24/24）。

### 152/154/156 要点

- 新增 `scripts/store-tools/lib/pg-url.js`：正式入口自己的严格 URL 解析，保留标准 sslmode 与 `sslrootcert`/`sslcert`/`sslkey`；未知/重复参数、fragment、非法百分号编码、空值、`ssl` 与 `sslmode` 并存、`disable` 带证书参数、verify-* 缺 CA 一律在任何连接前拒绝，且不回显参数名/值/URL/密码。
- helper：`toolEnv(password, connection)` 先清除继承的 `PGPASSWORD/PGSSLMODE/PGSSLROOTCERT/PGSSLCERT/PGSSLKEY` 再写入本次策略（native 与内部检查不再因旧环境产生不同策略）；`sslOptionsForClient` 在 `require` 有 CA 时校验、client cert/key 在非 verify 模式也不忽略、verify-ca/full 必须有 CA；argv 仍无密码/URL/TLS 参数。
- `assertEmptyTarget`：接入唯一单调总期限与取消（连接→identity→counts→结束都用当前剩余），预算在发起 SQL 之前取；设置真实 `connectionTimeoutMillis` 与 `statement_timeout`；不再调用不存在的 `destroy()`，改用有界 `endClient` 观察真实结束，结束失败与原失败并存可见。
- `runStoreTools` 测试助手：spawn 起分别观察 error/真实 close；超时用同一绝对 grace 终止并等待真实 close（killer 的 error 不当 close）；超时/未确认关闭直接抛错，普通负向断言无法吞掉；临时目录清理失败会打印并由 `after()` 断言。
- 新增真实负向：无 TLS 服务上 `sslmode=require` 的备份不产出文件、恢复（用真实 dump）在连接策略类失败、目标库 0 个用户对象、源不变；TLS 参数传播与策略不降级由 helper 单测覆盖。

同范围的历史最终记录（保留，供 root 对照）：helper `deepseek-145-pg-backup-tools-final.log`（24/24，19952.83ms）、tools 负向 `deepseek-107-store-tools-negatives-final.log`（9/9，17837.10ms）。review-151 修的是终止结算竞态，未改其它语义。

首轮失败历史（保留，不复用为通过）：

| # | 命令 | 结果 | 日志 |
|---|---|---|---|
| F1 | helper 整包（修订前） | 24 tests / 17 pass / **7 fail**，自然 10.0679s | `.cache/review/deepseek-145-pg-backup-tools.log` |
| F2 | tools 定向负向（修订前） | 9 tests / 8 pass / **1 fail**（我自己的用例重复传了 `--schema`），自然 17.562s | `.cache/review/deepseek-107-store-tools-negatives.log` |
| F3 | helper 独立复跑（root，review-151 前） | 24 tests / 23 pass / **1 fail**（`termination === null` 竞态），自然 20613.39ms | `.cache/review/root-149-helper-independent.log`（root 侧） |
| F4 | tools 负向（本地模式用例首次） | 11 tests / 10 pass / **1 fail**（restore 用例的 `--in` 文件不存在，先命中“文件不存在”） | `.cache/review/deepseek-107-store-tools-negatives-final2.log` |

F1 的 7 项失败根因（已修，见第 5 节）：`runCommand` 结算丢失 `stdout/stderr` 契约（影响 3 项，含真实 drill 的 `toolVersions`）、`fetchVendorChecksum`/`withPrepareLock` 未导出（3 项）、以及我最初对异步 spawn error 的错误断言（1 项，按 review-140/149 改为“真实 close 可确认、spawnError 必须失败”）。

F3 的根因（review-151，已修）：`child.close` 回调立即结算，而 `terminateOnce` 里 `terminateChild` 仍在等辅助 `taskkill` 的真实 close，于是先结算的 payload 里 `termination` 还是 null。现在的实现是：真实 close 立即缓存；若已有 `terminationInFlight`，最终结算必须等这一条单一有界终止流程（含辅助进程真实 close）完成后才生成 payload，超时/取消身份与 `killerClosed` 都保留，终止流程内任何拒绝都转成可见字段而不是 unhandled rejection。测试用同一真实场景连续采样 3 次验证该竞态。

## 4. 真实工具与版本证据

| 项 | 值 |
|---|---|
| 客户端 | `pg_dump (PostgreSQL) 16.11`、`pg_restore (PostgreSQL) 16.11`（`--version` 真实输出） |
| 归档 | 324093756 bytes；本地 SHA-256 `3761aee1252a2083679020b5dc79c75df2d567eea708a2cbb9f6ff5402e27101`（每次运行重算并核对） |
| 供应商校验 | EDB 该 artifact 旁不发布 checksum（`.sha256` 返回 403）→ `vendorChecksum.available=false`，只声明本地摘要，不冒充签名 |
| 缓存复用 | 缓存模式只校验，不下载、不解压；`node scripts/prepare-worker.js` 实测第一次 5.3s（含 324MB 摘要）、第二次 1.9s |
| 服务端 | embedded-postgres `16.14`（测试运行器启动，随机端口/临时目录，结束后删除） |

## 5. review-145 授权范围内 helper 的实际修订

| 目标 | 实现 |
|---|---|
| spawn 起分别观察 error 与真实 close | `observeChild()` 在 spawn 时缓存 `close`/`error`；`runCommand` 的超时/取消/错误结算都带 `closeConfirmed`，`exitCode`/PID 存活不再充作 close；迟到等待直接命中缓存（测试：正常 code0+stdout、迟到 wait 立即返回 true） |
| 单一有界 close grace | 超时/取消共用同一绝对 `closeDeadline`，`terminateChild` 与真实 close 等待各取剩余值；`graceLeft()` 不重置 |
| 终止只针对自有 pid、辅助进程需确认 close | `taskkill /pid <pid> /f`（无 `/t`）；killer 在 spawn 时被观察，`killerClosed` 进结算（测试：detached 兄弟进程存活 + killer 真实 close） |
| checksum deadline/取消 | 手动逐跳固定官方 HTTPS origin、上限 3 跳、AbortSignal、响应体 ≤4096 bytes；超时/取消抛错，真 403 仍 `available:false`（测试覆盖三种） |
| prepare 贯穿总 deadline | `createCommandDeadline` 覆盖 download/digest/checksum/lock/listing/extract/versions，`step()` 只收紧不重置 |
| extraction 传取消、staging 只在真实 close 后清理 | `tar -xf` 传 `shouldCancel`；未确认 close 时保留 staging 并报错，不发布 |
| lock 所有权 | 记录 pid+token+文件 identity；只有 mtime 变旧**不**删；dead owner 需内容与 identity 两次一致才恢复；release 只在仍持有同一 token/identity 时删除（测试覆盖 live owner/不可读锁/dead owner/被替换锁） |
| dump/restore 保证保留 | 真实 close 后才返回成功，未确认 close 报失败；损坏 dump 单事务回滚、空目标拒绝、PGPASSWORD 仅子进程 env；新增 `spawnError` 显式失败 |

## 6. store-tools 负向覆盖（9 项）

参数严格性（未知/重复/缺值/非法预算/非法 schema/位置参数，退出码 2 且不触碰源库）｜不支持 schema 版本（源 db/WAL 哈希不变、目标零表）｜错误目标 key（在创建目标前拒绝）｜错误 source key（重加密前拒绝）｜目标非空拒绝且既有行不变｜真锁 + 短预算（外层 label 超时、子进程真实 close、未开始导入、源不变）｜SIGINT 取消（退出码 130、`cancelled`、未开始导入）｜敏感标记（`review139_TEST_SECRET_MARKER` 等 7 种非法输入均不出现在 stdout/stderr）｜输出不回显 URL/密码/key/快照明文。

## 7. 已实现的跨平台边界与未决

- 缓存模式保留 EDB Windows 构建的平台限制（`preparePgBackupTools` 在非 win32 直接拒绝），这是冻结 helper 的既有边界；其他平台/其他安装由 `--pg-dump/--pg-restore` 本地模式提供（真实 `--version` + 同主版本 ≥16 + 平台正确文件名）。本机只在 Windows 上实测真实工具，Linux 分支未在本机伪装验证。
- 原生 SQLite 单条阻塞语句不可中断：外层只能终止导出子进程；短预算证据是“外层有界失败 + 真实 close + 未开始导入”。
- 迁移后的源哈希复核与快照文件读取/解析是父进程内同步本地操作，受 `--max-bytes` 规模约束但不被 operation deadline 中断；迁移后的正式 SQLite 服务调用属于 `tests/integration/pg-store-transfer.test.js`（143 版，待 150 fixture 接口冻结后由我引入）。
- 审计链外部 checkpoint（G5）未接入，工具不声称 checkpoint 延续。

## 8. 复跑命令

```bash
node scripts/run-pg-tests.js tests/pg-backup-tools/pg-backup-tools.test.js
node scripts/run-pg-tests.js tests/store-tools/store-tools-negatives.test.js
```
