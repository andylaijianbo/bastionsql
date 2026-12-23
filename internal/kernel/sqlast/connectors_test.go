package sqlast_test

import (
	"strings"
	"testing"

	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
)

func TestConnectorDialectNormalization(t *testing.T) {
	cases := map[string]string{
		"starrocks":  "mysql",
		"doris":      "mysql",
		"mariadb":    "mysql",
		"clickhouse": "clickhouse",
		"ch":         "clickhouse",
		"trino":      "trino",
		"presto":     "trino",
		"sqlserver":  "sqlserver",
		"mssql":      "sqlserver",
		"oracle":     "oracle",
		"ora":        "oracle",
	}
	for input, want := range cases {
		if got := sqlast.NormalizeDialect(input); got != want {
			t.Fatalf("NormalizeDialect(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestClickHouseAnalyzerReadOnly(t *testing.T) {
	an, err := sqlast.NewAnalyzer(64, 1)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}
	res, err := an.ValidateReadOnly("SELECT region, count() AS n FROM orders PREWHERE created_at >= :since GROUP BY region ORDER BY region LIMIT 100", "clickhouse")
	if err != nil {
		t.Fatalf("ClickHouse read query rejected: %v", err)
	}
	if !res.IsReadOnly || len(res.Tables) != 1 || res.Tables[0] != "orders" {
		t.Fatalf("unexpected ClickHouse analysis: %#v", res)
	}
	if !strings.Contains(res.DriverSQL, "created_at >= ?") || len(res.Bindings) != 1 || res.Bindings[0].Name != "since" {
		t.Fatalf("expected rewritten placeholder binding, got driverSQL=%q bindings=%#v", res.DriverSQL, res.Bindings)
	}

	cteRes, err := an.ValidateReadOnly("WITH recent AS (SELECT id FROM orders WHERE status = 'paid') SELECT id FROM recent", "clickhouse")
	if err != nil {
		t.Fatalf("ClickHouse CTE rejected: %v", err)
	}
	if len(cteRes.Tables) != 1 || cteRes.Tables[0] != "orders" {
		t.Fatalf("CTE should be removed from tables, got %v", cteRes.Tables)
	}

	if res, err := an.ValidateReadOnly("SELECT * FROM numbers(10)", "clickhouse"); err != nil || !res.IsReadOnly {
		t.Fatalf("allowed ClickHouse table function numbers() rejected: res=%#v err=%v", res, err)
	}
	if res, err := an.ValidateReadOnly("SELECT * FROM orders FINAL WHERE id = :id", "clickhouse"); err != nil || !res.IsReadOnly {
		t.Fatalf("ClickHouse FINAL query rejected: res=%#v err=%v", res, err)
	}

	reject := []struct {
		name string
		sql  string
	}{
		{"system database", "SELECT name FROM system.users"},
		{"file table function", "SELECT * FROM file('/etc/passwd')"},
		{"url table function", "SELECT * FROM url('http://169.254.169.254/latest/meta-data')"},
		{"remote table function", "SELECT * FROM remote('db.example.com', default.orders)"},
		{"settings clause", "SELECT * FROM orders SETTINGS max_threads = 2"},
		{"format clause", "SELECT * FROM orders FORMAT JSON"},
		{"sleep function", "SELECT sleep(1)"},
		{"dictGet function", "SELECT dictGet('lookup', 'value', 'key')"},
		{"multiple statements", "SELECT 1; DROP TABLE orders"},
		{"insert statement", "INSERT INTO orders (id) VALUES (1)"},
	}
	for _, tc := range reject {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := an.ValidateReadOnly(tc.sql, "clickhouse"); err == nil {
				t.Fatalf("expected ClickHouse SQL to be rejected: %s", tc.sql)
			}
		})
	}
}

func TestTrinoAnalyzerReadOnly(t *testing.T) {
	an, err := sqlast.NewAnalyzer(64, 1)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}
	res, err := an.ValidateReadOnly("SELECT region, count(*) AS n FROM orders WHERE created_at >= :since GROUP BY region", "trino")
	if err != nil {
		t.Fatalf("Trino read query rejected: %v", err)
	}
	if !res.IsReadOnly || len(res.Tables) != 1 || res.Tables[0] != "orders" {
		t.Fatalf("unexpected Trino analysis: %#v", res)
	}
	if !strings.Contains(res.DriverSQL, "created_at >= ?") || len(res.Bindings) != 1 || res.Bindings[0].Name != "since" {
		t.Fatalf("expected Trino ? placeholder binding, got driverSQL=%q bindings=%#v", res.DriverSQL, res.Bindings)
	}

	for _, sql := range []string{
		"SELECT * FROM system.runtime.nodes",
		"SELECT * FROM orders FOR UPDATE",
		"SELECT 1; DROP TABLE orders",
		"INSERT INTO orders (id) VALUES (1)",
	} {
		if _, err := an.ValidateReadOnly(sql, "trino"); err == nil {
			t.Fatalf("expected Trino SQL to be rejected: %s", sql)
		}
	}
}

func TestSQLServerAnalyzerReadOnly(t *testing.T) {
	an, err := sqlast.NewAnalyzer(64, 1)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}
	res, err := an.ValidateReadOnly("SELECT order_id, status FROM dbo.orders WHERE status = :status", "sqlserver")
	if err != nil {
		t.Fatalf("SQL Server read query rejected: %v", err)
	}
	if !res.IsReadOnly || len(res.Tables) != 1 || res.Tables[0] != "dbo.orders" {
		t.Fatalf("unexpected SQL Server analysis: %#v", res)
	}
	if !strings.Contains(res.DriverSQL, "status = ?") || len(res.Bindings) != 1 {
		t.Fatalf("unexpected SQL Server placeholders: sql=%q bindings=%#v", res.DriverSQL, res.Bindings)
	}
	for _, sql := range []string{
		"SELECT * FROM sys.objects",
		"SELECT * FROM master.dbo.users",
		"SELECT * FROM OPENROWSET('SQLNCLI', 'Server=evil;', 'SELECT 1')",
		"INSERT INTO dbo.orders (order_id) VALUES (1)",
		"SELECT 1; DROP TABLE dbo.orders",
	} {
		if _, err := an.ValidateReadOnly(sql, "sqlserver"); err == nil {
			t.Fatalf("expected SQL Server SQL to be rejected: %s", sql)
		}
	}
}

func TestOracleAnalyzerReadOnly(t *testing.T) {
	an, err := sqlast.NewAnalyzer(64, 1)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}
	res, err := an.ValidateReadOnly("SELECT order_id, status FROM app.orders WHERE status = :status", "oracle")
	if err != nil {
		t.Fatalf("Oracle read query rejected: %v", err)
	}
	if !res.IsReadOnly || len(res.Tables) != 1 || res.Tables[0] != "app.orders" {
		t.Fatalf("unexpected Oracle analysis: %#v", res)
	}
	if !strings.Contains(res.DriverSQL, "status = :1") || len(res.Bindings) != 1 {
		t.Fatalf("unexpected Oracle placeholders: sql=%q bindings=%#v", res.DriverSQL, res.Bindings)
	}
	if _, err := an.ValidateReadOnly("SELECT * FROM dual", "oracle"); err != nil {
		t.Fatalf("Oracle dual query rejected: %v", err)
	}
	for _, sql := range []string{
		"SELECT * FROM SYS.USERS",
		"SELECT * FROM SYSTEM.USERS",
		"SELECT UTL_HTTP.REQUEST('http://169.254.169.254') FROM dual",
		"INSERT INTO app.orders (order_id) VALUES (1)",
		"SELECT 1 FROM dual; DROP TABLE app.orders",
	} {
		if _, err := an.ValidateReadOnly(sql, "oracle"); err == nil {
			t.Fatalf("expected Oracle SQL to be rejected: %s", sql)
		}
	}
}
