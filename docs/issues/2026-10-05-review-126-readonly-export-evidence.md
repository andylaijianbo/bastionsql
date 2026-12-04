# Review 126/131/132 证据：只读 SQLite 导出严格预算

**日期**：2026-10-05　**Node**：v22.22.1（`node:sqlite` 实验特性）

**范围**：仅 `src/server/store/sqlite.js` 的 `exportSqliteSnapshotReadOnly`、新增 `tests/store-snapshot/readonly-export.test.js`、本证据 MD。其他 Store/crypto/服务/CLI/harness/runner/package/lock 全部未动，未碰 129 jobs 测试，未改用户数据库。**不声称 G1 通过。**

## 固定源码（冻结基准）

| 文件 | SHA256 |
|---|---|
| `src/server/store/sqlite.js` | `D96C6825EB8E82CB5F57C7311A300FEC21834D89B074FA4018C1163AEBEAF508` |
| `tests/store-snapshot/readonly-export.test.js` | `75C58A1A4D5F97C7D92931AF5CFD7FC0EFF6555114094E43A0DF3393E3FD5E45` |
| `tests/store-snapshot/snapshot-contract.js`（被复用 fixture，未改） | `010EE3A0830E4B3D15E21DC662E30C59A84F7EF6099F9E5D4C3EA58350E6547F` |

`git diff` 中 `sqlite.js` 的大段改动属本任务开始前既有未提交工作（其他代理的 Store/snapshot 实现）；本次落在这个文件里的改动只有 `exportSqliteSnapshotReadOnly` 一个函数。

## 开工前定义的完成标准

1. 只读公共入口严格拒绝非法/未知预算，且在打开源文件之前拒绝。
2. 读取时就执行共享记录/字节/总 deadline 检查（不是读完再统计）。
3. 超预算或失败不返回快照、回滚并关闭只读连接，源 db 及存在的 WAL 不变。
4. 保持原 13 个集合完整、历史超过 100 条仍全部导出，密文与 token 摘要不变。
5. 非法预算与全程 deadline 共享同一单调时钟。
6. 同步 SQLite 边界如实说明，不宣称能中断任意原生单次语句。

## 实际实现（逐条）

1. **参数前置严格化**：`readOptions(options, EXPORT_OPTION_KEYS, "read-only SQLite export options")` → `normalizeBudgets` → `createSnapshotDeadline` 全部在 `new DatabaseSync(filePath, { readOnly: true })` 之前执行。`null`/`0`/非整数/`Infinity`/超硬上限/未知键/符号键/访问器键在打开源之前抛 `SQLAPI_VALIDATION_FAILED`。不再用 `options.maxTotalRecords ?? 200000` 这类兜底。
2. **读取时计数**：`readAllCollections(database, { add: (row) => counter.add(row), assertAlive: (phase) => deadline.assertAlive(phase || "read") })`。`counter` 来自共享 `createExportCounter(budgets, deadline)`，13 个集合共用同一记录/字节预算，逐行 `StatementSync.iterate()` 时计数，超限立即抛出。
3. **schema 核验在只读一致事务内**（review-126 复审要求）：顺序为 `BEGIN` → 事务内 `PRAGMA user_version` 核验 → 逐集合流式读取 → `deadline.assertAlive("commit")` → `COMMIT`。版本与行集是同一个一致视图，不再把 schema 检查与数据快照分开。
4. **锁预算为整数并实际核验**（review-131）：`busyBudget = Math.max(1, Math.min(5000, Math.floor(deadline.remaining() - 20)))`，向下取整只收紧、不扩大剩余期限；设置后读回 `PRAGMA busy_timeout`，与实际应用值不等则显式报错，不吞掉失败。
5. **失败收尾**：BEGIN 后置 `inTransaction`，任何异常先 `ROLLBACK`，只把真正的锁/`SQLITE_BUSY` 映射为 `deadline.lockError("lock")`（`timedOut=true`、`phase="lock"`）；schema 版本、记录/字节预算、畸形 JSON 等确定性失败原样抛出，不被误标为超时。`finally { database.close() }` 关闭只读连接。
6. **不启动源迁移**：只读连接不下发任何写语句，`PRAGMA query_only = ON` 作双保险；未调用 `createSqliteStore`，不触发源升级/建表。

## 命令与结果

| 命令 | 结果 | 自然退出/清理 |
|---|---|---|
| `node --test tests/store-snapshot/readonly-export.test.js` | **9/9 pass, 0 fail, 0 skip**，18405.68 ms，日志 `.cache/review/deepseek-126-readonly-export.log` | 无外部进程；临时库由 `after()` 删除 |
| `node --test tests/store-snapshot/memory.test.js tests/store-snapshot/sqlite.test.js` | **39/39 pass, 0 fail, 0 skip**，日志 `.cache/review/deepseek-126-sqlite-snapshot.log` | 无外部进程 |
| `node --test --test-name-pattern="small record budget stops the read" tests/store-snapshot/readonly-export.test.js` | **1/1 pass**，1121 ms，日志 `.cache/review/deepseek-132-readonly-early-abort.log` | 无外部进程 |

说明：上面的 9/9 是加入 review-132 新项之前的整包结果；加入新项后文件为 10 项，按 root 指示只对新项定向跑一次（第三行），未重跑旧整包。`deepseek-126-readonly-export.log` 这一路径被复用，root 先前看到的同项 9/9（17.946 秒）记录已被覆盖，实测数字以本条与 root 侧记录为准。旧包 39/39 保留，未改。

## review-132：真实早期中止证明

哨兵：在真实自建源最后一个被读取的集合 `audit_events` 的 JSON 列写入损坏值（`actor_roles = '{broken'`），并保持一个写连接使 `-wal` 实际存在。

| 场景 | 观察到的失败 | 含义 |
|---|---|---|
| `maxTotalRecords: 10` | `KernelError: snapshot export exceeds the 10 record budget` | 预算在第 9 个集合 `invocations` 内即超限停止，未触及后部损坏行；"先读完再统计"的实现在同一输入上会抛 JSON 错误 |
| 充足预算（同一源） | `SyntaxError: Expected property name or '}' in JSON at position 1 (line 1 column 2)` | 证明哨兵有效，预算路径确实没有读过它 |

两次调用后 `sourceHashes` 的 db 与既有 `-wal` 哈希均不变（只有 `-shm` 属活共享内存可能变化）。

## review-131：浮点锁预算修复

复现（root 日志 `.cache/review/root-readonly-export-small-budget-during126.log`，保留未改）：`totalTimeoutMs=200/1000/5000` 被 busy_timeout 读回核对全部拒绝，期望 `178.3339` 实际读回 `178`、`979.805→979`、`4979.8255→4979`。根因是 `deadline.remaining()` 为单调浮点，而 SQLite 按整毫秒截断。

修复后实测：`totalTimeoutMs=200/1000/5000` 在真实源上全部成功且集合完整（新测试第 6 项）；独立 writer 持 `BEGIN EXCLUSIVE` 时仍拒绝、`timedOut=true`、`phase="lock"`、源 db/既有 WAL 哈希不变（新测试第 7 项）。

## 边界（如实声明）

- **原生单条语句不可中断**：`node:sqlite` 的 busy 重试在单条阻塞语句内部生效，实测同一条被阻塞读在设置 `busy_timeout` 为 50/200/1000 ms 时分别等待约 327/673/1812 ms（会超过所设值）。因此整数锁预算保证"设置值被真实应用"，总期限只在语句之间被检查；单条阻塞的失败可能超出总预算，本包不宣称能中断它。未通过的路径均未改动源。
- SQLite使用本地同步只读事务；COMMIT抛错时不返回快照，finally关闭连接。不把PostgreSQL网络COMMIT应答丢失的情形套到本接口。
- **`-shm` 是活共享内存**：只读连接可能触碰它（实测仅 `-shm` 变化，db 与既有 `-wal` 不变），它不属持久源内容。
- 临时库全部在系统临时目录自建并清理，未修改任何用户数据库；未注入生产后门或模拟内部 counter。
- 本包未接 config/CLI/HTTP，未承担107正式迁移；项目review09的106启动包已实施但仍等待完整回归。G1未宣称完成。

## root 独立复跑（固定源）

```text
node --test tests/store-snapshot/readonly-export.test.js
node --test tests/store-snapshot/memory.test.js tests/store-snapshot/sqlite.test.js
```

固定源哈希见文首；fixture 由 `tests/store-snapshot/snapshot-contract.js` 的 `seed()` 生成（13 集合、120 条 invocation/audit 历史），损坏 JSON 只写在本测试自建的临时库中。
