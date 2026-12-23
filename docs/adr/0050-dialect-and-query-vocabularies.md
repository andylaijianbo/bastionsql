# 0050 SQL 方言、查询操作符与前端词汇表单一来源

2026-12-23 · 已采纳

多数据源（PostgreSQL、MySQL/MariaDB/TiDB、StarRocks/Doris、ClickHouse、Trino、SQL Server、Oracle、SQLite）与声明式查询过滤/排序白名单落地后，方言归一化、派生表别名、标识符引号与过滤操作符分别散落在 `kernel/sqlast`、`engine/guardrails`、`contract/compiler.go`、`engine/datasource` 及多个前端组件中，导致 Oracle 派生表 `AS` 语法错误以及新增方言/操作符时的同步漂移风险。

本决策确立以下权威来源与可执行约束：

- `internal/kernel/sqlast/dialect.go` 为 SQL 方言语法规则的唯一来源：`NormalizeDialect`、`IsMySQLWire`、`DerivedTableAlias`（Oracle 省略 `AS`）与 `QuoteIdentifier`。`internal/engine/guardrails` 直接调用该包，不再维护本地包装函数。
- `internal/contract/types.go` 导出可选数据源方言顺序 `DatasourceDialects()` 与声明式查询过滤操作符 `QueryFilterOperators()` / `IsQueryFilterOperator(op)`，`internal/contract/compiler.go` 不再维护私有 `queryOpSet`。
- `internal/engine/datasource/registry.go` 中 `driverKind` 仍保留 `starrocks`/`doris` 与 `mysql` 的事务语义差异，网络 SQL 驱动集合收敛为 `networkSQLDrivers` 供 `Evict` 与连接池构建共用。
- `web/src/api/client.ts` 镜像导出只读列表 `datasourceDialects`、`queryFilterOperators` 与辅助函数 `usesBacktickIdentifiers`，`DatasourcesView`、`SqlEditor` 与 `SchemaQueryDraft` 全部从此消费。
- `internal/architecture/web_contract_test.go` 双向校验 Go 权威列表与 Web 镜像一致；`web/src/test/architecture.test.ts` 禁止内联方言 `<option>` 与 MySQL 家族字符串数组，并禁止 `web/src/components/ui/` 与 `web/src/lib/` 残留无生产引用文件。
- `internal/kernel/authn/tokens.go` 补齐 `OAuthClientIDPrefix` 与 `OAuthClientSecretPrefix`，`internal/architecture/token_prefix_test.go` 将 `OAuthTokenPrefix` 与上述两者一并纳入字面量禁令。
