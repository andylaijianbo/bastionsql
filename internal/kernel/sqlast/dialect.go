package sqlast

import (
	"fmt"
	"strings"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
)

// NormalizeDialect canonicalizes SQL dialect names to the parser family used
// for validation. MySQL-wire warehouses (StarRocks, Doris, TiDB, MariaDB) share
// the MySQL parser; ClickHouse and Trino keep their own grammar families.
func NormalizeDialect(dialect string) string {
	switch strings.ToLower(strings.TrimSpace(dialect)) {
	case "", "postgresql", "postgres", "pg":
		return "postgresql"
	case "mysql", "mariadb", "starrocks", "doris", "tidb":
		return "mysql"
	case "sqlite", "sqlite3":
		return "sqlite"
	case "clickhouse", "ch":
		return "clickhouse"
	case "trino", "presto":
		return "trino"
	case "sqlserver", "mssql":
		return "sqlserver"
	case "oracle", "ora":
		return "oracle"
	default:
		return strings.ToLower(strings.TrimSpace(dialect))
	}
}

// IsMySQLWire reports whether dialect speaks the MySQL wire protocol and
// shares MySQL identifier quoting and parser rules.
func IsMySQLWire(dialect string) bool {
	return NormalizeDialect(dialect) == "mysql"
}

// DerivedTableAlias formats a subquery table alias for the target SQL dialect.
// Oracle forbids the AS keyword on derived-table aliases.
func DerivedTableAlias(dialect, alias string) string {
	if NormalizeDialect(dialect) == "oracle" {
		return alias
	}
	return "AS " + alias
}

// QuoteIdentifier wraps a validated SQL identifier using dialect-native quotes.
func QuoteIdentifier(dialect, ident string) (string, error) {
	switch NormalizeDialect(dialect) {
	case "mysql":
		return "`" + ident + "`", nil
	case "postgresql", "sqlite", "clickhouse", "trino":
		return `"` + ident + `"`, nil
	case "sqlserver":
		return "[" + ident + "]", nil
	case "oracle":
		return ident, nil
	default:
		return "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported dialect %q for SQL identifier quoting", dialect))
	}
}
