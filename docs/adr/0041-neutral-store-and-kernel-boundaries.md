# 0041. 存储方言、时间格式与凭据格式下沉到中立内核

## 状态

已接受（2026-12）

## 背景

架构扫描发现三处依赖方向违规：

1. `internal/demo` 为了生成演示账号的密码哈希，直接依赖 `internal/surface/httpcontrol`。演示种子数据是内核级能力，不应反向依赖 HTTP 面。
2. `internal/store/idempotency` 依赖具体的 `internal/store/sqlstore`，只是为了复用方言实现、时间序列化格式和 `ParseTime`。
3. `internal/surface/ops` 为了暴露 `MigrationStatus` 依赖具体的 `internal/store/sqlite`，导致运维面与某一种存储绑定。

这些依赖让具体实现成为事实上的公共契约，任何存储层重构都会波及上层，也造成同一语义（方言、时间格式、迁移状态）在多处重复定义。

## 决策

1. 新增 `internal/store/sqldialect`，只包含 `Dialect` 接口与 `SQLiteDialect`、`PGDialect` 两个实现，不依赖任何具体 Store。
2. `internal/store` 作为存储中立契约，持有跨实现共享的类型：`MigrationStatus`、`StorageTimeFmt`、`ParseTime`。
3. 新增 `internal/kernel/authn`，持有 PBKDF2-SHA256 凭据格式的 `HashPassword`、`VerifyPassword`、`DummyHash`。Control Plane、demo 种子与测试共用这一实现。
4. `sqlstore`、`sqlite`、`postgres`、`idempotency`、`ops`、`app`、`demo` 全部改为依赖上述中立包；被替代的旧定义与旧调用点删除，不保留兼容别名（`sqlite.MigrationStatus` 别名同步移除）。

## 后果

- 依赖方向恢复为「具体实现 → 中立契约」，`demo` 与 `ops` 不再依赖任何 surface 或具体 Store。
- 凭据格式只有一处实现，避免演示环境与生产登录逻辑漂移。
- 后续新增存储实现只需实现 `sqldialect.Dialect`，不再需要修改 `idempotency`、`ops`。
- `sqlstore` 不再导出方言与时间格式；外部调用者若直接引用这些符号必须迁移（本仓库内已全部迁移）。
