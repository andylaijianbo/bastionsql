# Review 75/78 证据：三 Store 完整快照预备包

> **2026-10-05 撤回与更新**：review-82/91 复测发现本页下面“107 项全绿”只覆盖当时的 helper 与入口，未覆盖真实实例 key、malformed 密文、出口预算归一化与全路径总期限。上一交付的“全范围完成”撤回为**尚未验收**。当前状态与逐条实际入口证据见 `docs/issues/2026-10-05-review-82-91-snapshot-evidence.md`（memory/SQLite 39/39、PG snapshot 25/25、完整默认 PG 173/173，均 0 skip）。下文命令与数据保留为当时快照。

**日期**：2026-10-05　**范围**：仅 `src/server/store/{snapshot.js,index.js,sqlite.js,postgres.js}`、`tests/store-snapshot/**`、`tests/integration/pg-store-snapshot.test.js`。未接 config/server factory/CLI/HTTP/crypto/migrations/package/备份工具/他方模块，未切换正式默认存储，未启动 review09。

## 命令与结果（真实 PostgreSQL 16.14）

```
npm run test:postgres -- "tests/integration/pg-store*.test.js" "tests/store-contract/**/*.test.js" "tests/store-snapshot/**/*.test.js"
# tests 107 / suites 6 / pass 107 / fail 0 / skipped 0
# embedded PostgreSQL 16.14 started, stopped, temporary data removed

node --test tests/store-snapshot/memory.test.js tests/store-snapshot/sqlite.test.js
# tests 11 / pass 11 / fail 0 / skipped 0（memory 5、sqlite 5 + 只读导出 1）
```

## 实现要点

1. **逻辑格式**：`snapshotVersion=1` + 固定 13 集合白名单（apis/candidates/approvals/releases/activations/consumers/credentials/bindings/invocations/datasources/accounts/authorTokens/auditEvents）；camelCase、ISO 时间、datasource 保留 `connectionEnc` 原密文；不含明文连接/密码/token/参数，不打印 stdout。
2. **完整历史**：导出走完整表读取（非 `list()` 上限）；合同断言每个集合都有数据且 audit/invocations 各 **120 条**（>100），密文以 `enc:` 开头且明文密码不出现在快照中。
3. **一致时点**：memory 取单次 `committed` 快照；SQLite 单读事务；PG 单连接 `REPEATABLE READ READ ONLY` 事务 + 有界批次（batchSize 默认 500，超预算拒绝而非截断）。
4. **原子空目标导入**：默认仅空目标，`allowNonEmpty` 直接拒绝；导入在一个事务内完成（PG 复用 store 的 advisory 串行化锁 → **跨进程原子**；SQLite `BEGIN IMMEDIATE`）；并发两个 PG 导入实测**恰好一个成功**；PG 数据库级失败（candidates.state NOT NULL）整批回滚、目标仍 0 对象。
5. **密文与密钥**：导入用目标 crypto 验解密文，错 key 报 “cannot be decrypted with the target key”，不当作空连接；非 `enc:` 明文拒绝；提供显式 `reencrypt + sourceCrypto` 重加密契约。
6. **只读 SQLite 导出**：`new DatabaseSync(file, { readOnly: true })` + `PRAGMA query_only`，校验既有 `user_version` 但不升级/不写 WAL；实测导出前后原文件与 `-wal/-shm` 的 sha256 完全一致。
7. **review-78 校验边界**：预算必须安全正整数（`1e100`、`Number.MAX_SAFE_INTEGER+1` 拒绝）并受硬上限（记录 1e7 / 字节 2GiB / 批 1e5 / 总期限 1h）；字节按 **UTF-8 实际字节**（`Buffer.byteLength`）计；**顶层对象、collections 包装与数组索引的 accessor 在读取前拒绝**，实测 getter 调用次数为 **0**；非法输入一律失败且目标保持空。

## 边界与未完成项

- 仍不声称 G1 完成：正式 config/CLI/服务接入、SQLite→PG 迁移/备份 CLI 接入属 review-09，等 G0（73/74/76/77）通过后再派发。
- 快照是**内部受控对象**，尚未落地为文件或 CLI 输出。
- 本包未改 package/锁与备份工具；backup tools（review-70）与 PG store（review-43）既有验收不受影响（107 项含其回归）。
