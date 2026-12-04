# Review189 证据：G2 迁移追加后的未知版本拒绝验证

日期：2026-10-13。执行者 DeepSeek V4.1 Flash。仅修改 `tests/integration/pg-store-transfer.test.js`，未改其他 fixture/private helper/脚本/生产源码，未提交、未 push、未部署。

## 实际 diff（最小修改）

1. 新增导入（第 47 行）：

```js
const { CODE_SCHEMA_VERSION } = require("../../src/server/store/migrations");
```

2. “未知未来版本被拒绝”用例：固定版本 2 改为构建版本之后的版本（`CODE_SCHEMA_VERSION + 1`，当前为 6），SQL 参数化：

```diff
         await adminQuery(
           pool,
-          `INSERT INTO "${futureSchema}".schema_migrations (version, name, checksum) VALUES (2, 'future', NULL)`,
-          [],
+          // One version above this build's registry, so the value stays a real
+          // future version regardless of how many migrations are appended.
+          `INSERT INTO "${futureSchema}".schema_migrations (version, name, checksum) VALUES ($1, 'future', NULL)`,
+          [CODE_SCHEMA_VERSION + 1],
           "record future version"
         );
```

未改动任何断言：原拒绝（`code != 0`、消息匹配 `/newer than this build/`）、目标表集合仍只有 `["schema_migrations"]`、无半导入、资源归属与回滚断言全部保留；`--source-key-env`/`baseEnv`/超时预算未变。

修改后文件 SHA256：`DEB80BEDE40A21E0E5F6855F2B5C8175600D26BFF00D1FAAEA880E3A348CB6C4`。

## 验证（正式 transfer 测试，自然退出）

命令：`node scripts/run-pg-tests.js tests/integration/pg-store-transfer.test.js`

```
ok 1 - a read-only SQLite store migrates completely into an empty PostgreSQL schema with re-encryption
ok 2 - a real service is backed up, restored into a new database and serves a real invocation
ok 3 - a read-only SQLite store refuses a wrong key, a future schema, a non-empty target and an expired budget without a half-import
ok 4 - a termination signal cancels the migration, closes its child and never imports
ok 5 - restore refuses a corrupted dump without leaving a partial structure
# tests 5
# pass 5
# fail 0
# cancelled 0
# skipped 0
[pg-test] embedded PostgreSQL stopped and temporary data removed
```

进程退出码 0；本次运行自有的 embedded PostgreSQL 已停止且临时数据目录被移除；未终止任何未知进程，未清理历史未知目录。日志：`.cache/transfer-189.log`。

## 保留

- G1 未知未来版本拒绝要求继续有效，拒绝条件未降低、断言未删除、公共工具与 fixture 未修改。
- 本包只证明该测试与追加后的 registry（版本 5）一致；不改变 G2/性能基线结论。
