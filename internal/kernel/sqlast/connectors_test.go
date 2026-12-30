package sqlast_test

import (
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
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
	if !res.IsReadOnly || res.StatementType != "SELECT" || !res.HasWhere || len(res.Tables) != 1 || res.Tables[0] != "orders" {
		t.Fatalf("unexpected Trino analysis: %#v", res)
	}
	if !strings.Contains(res.DriverSQL, "created_at >= ?") || len(res.Bindings) != 1 || res.Bindings[0].Name != "since" {
		t.Fatalf("expected Trino ? placeholder binding, got driverSQL=%q bindings=%#v", res.DriverSQL, res.Bindings)
	}

	// Legitimate complex Trino: UNNEST, lambdas with :param, TRY/CAST, ARRAY, MAP, 3-part catalog.schema.table.
	complexSQL := `
		SELECT o.id,
		       filter(o.items, x -> x > :min_val) AS kept_items,
		       TRY(CAST(o.raw_amount AS INTEGER)) AS amt,
		       ARRAY[1, 2, 3] AS nums,
		       MAP(ARRAY['a'], ARRAY[1]) AS m,
		       t.x
		FROM hive.sales.orders o
		CROSS JOIN UNNEST(o.arr) AS t(x)
		WHERE o.status = :status
		  AND o.region IS DISTINCT FROM :excluded_region
		  AND EXTRACT(YEAR FROM o.created_at) >= :min_year
	`
	cRes, err := an.ValidateReadOnly(complexSQL, "trino")
	if err != nil {
		t.Fatalf("complex Trino query rejected: %v", err)
	}
	if !cRes.IsReadOnly || !cRes.HasWhere || len(cRes.Tables) != 1 || cRes.Tables[0] != "hive.sales.orders" {
		t.Fatalf("unexpected complex Trino analysis: %#v", cRes)
	}
	if len(cRes.Bindings) != 4 || cRes.Bindings[0].Name != "min_val" || cRes.Bindings[1].Name != "status" ||
		cRes.Bindings[2].Name != "excluded_region" || cRes.Bindings[3].Name != "min_year" {
		t.Fatalf("unexpected Trino bindings: %#v (driverSQL=%q)", cRes.Bindings, cRes.DriverSQL)
	}
	if !strings.Contains(cRes.DriverSQL, "x -> x > ?") {
		t.Fatalf("expected Trino lambda placeholder rewrite, got %q", cRes.DriverSQL)
	}
	if got := cRes.ColumnDependency("hive.sales", "orders", "id"); got != "possible" {
		t.Fatalf("expected lineage status 'possible' for hive.sales.orders, got %q", got)
	}

	// Trino UNNEST WITH ORDINALITY and CTE.
	ordSQL := `
		WITH base AS (
			SELECT id, arr FROM hive.sales.orders WHERE id > :min_id
		)
		SELECT b.id, t.x, t.ord
		FROM base b
		CROSS JOIN UNNEST(b.arr) WITH ORDINALITY AS t(x, ord)
	`
	ordRes, err := an.ValidateReadOnly(ordSQL, "trino")
	if err != nil {
		t.Fatalf("Trino UNNEST WITH ORDINALITY rejected: %v", err)
	}
	if len(ordRes.Tables) != 1 || ordRes.Tables[0] != "hive.sales.orders" {
		t.Fatalf("expected CTE base stripped leaving hive.sales.orders, got %v", ordRes.Tables)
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
	if !res.IsReadOnly || res.StatementType != "SELECT" || !res.HasWhere || len(res.Tables) != 1 || res.Tables[0] != "dbo.orders" {
		t.Fatalf("unexpected SQL Server analysis: %#v", res)
	}
	if !strings.Contains(res.DriverSQL, "status = ?") || len(res.Bindings) != 1 {
		t.Fatalf("unexpected SQL Server placeholders: sql=%q bindings=%#v", res.DriverSQL, res.Bindings)
	}

	// Legitimate complex T-SQL: TOP (n), [dbo].[Orders], CROSS/OUTER APPLY, WITH (NOLOCK),
	// WITH (READUNCOMMITTED), DATEADD, GETDATE, ISNULL, CTE, OFFSET/FETCH, :param.
	complexSQL := `
		WITH recent_orders AS (
			SELECT TOP (10)
			       o.order_id,
			       ISNULL(o.note, '') AS note,
			       o.[col]]name] AS escaped_col
			FROM [dbo].[Orders] o WITH (NOLOCK)
			CROSS APPLY (
				SELECT TOP (1) i.sku
				FROM [dbo].[OrderItems] i WITH (READUNCOMMITTED)
				WHERE i.order_id = o.order_id
			) first_item
			OUTER APPLY (
				SELECT COUNT(1) AS cnt
				FROM [dbo].[Payments] p WITH (NOLOCK)
				WHERE p.order_id = o.order_id
			) pay
			WHERE o.created_at >= DATEADD(day, -7, GETDATE())
			  AND o.status = :status
			ORDER BY o.order_id DESC
			OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY
		)
		SELECT * FROM recent_orders
	`
	cRes, err := an.ValidateReadOnly(complexSQL, "sqlserver")
	if err != nil {
		t.Fatalf("complex SQL Server query rejected: %v", err)
	}
	if !cRes.IsReadOnly || len(cRes.Tables) != 3 {
		t.Fatalf("unexpected complex SQL Server analysis: %#v", cRes)
	}
	if cRes.Tables[0] != "dbo.OrderItems" || cRes.Tables[1] != "dbo.Orders" || cRes.Tables[2] != "dbo.Payments" {
		t.Fatalf("unexpected SQL Server tables: %v", cRes.Tables)
	}
	if len(cRes.Bindings) != 1 || cRes.Bindings[0].Name != "status" || !strings.Contains(cRes.DriverSQL, "o.status = ?") {
		t.Fatalf("unexpected SQL Server bindings: %#v driverSQL=%q", cRes.Bindings, cRes.DriverSQL)
	}
	if got := cRes.ColumnDependency("dbo", "Orders", "order_id"); got != "possible" {
		t.Fatalf("expected lineage status 'possible' for dbo.Orders, got %q", got)
	}

	// Bracket identifier with ]] escape containing :not_a_param must not produce a binding.
	escRes, err := an.ValidateReadOnly("SELECT [a]]:not_a_param] FROM [dbo].[Orders] WHERE id = :id", "sqlserver")
	if err != nil {
		t.Fatalf("SQL Server escaped bracket query rejected: %v", err)
	}
	if len(escRes.Bindings) != 1 || escRes.Bindings[0].Name != "id" {
		t.Fatalf("expected only :id binding, got %#v (driverSQL=%q)", escRes.Bindings, escRes.DriverSQL)
	}

	for _, sql := range []string{
		"SELECT * FROM sys.objects",
		"SELECT * FROM [sys].[objects]",
		"SELECT * FROM master.dbo.users",
		"SELECT * FROM msdb.dbo.sysjobs",
		"SELECT * FROM tempdb.dbo.tmp",
		"SELECT * FROM master..sysobjects",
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
	if !res.IsReadOnly || res.StatementType != "SELECT" || !res.HasWhere || len(res.Tables) != 1 || res.Tables[0] != "app.orders" {
		t.Fatalf("unexpected Oracle analysis: %#v", res)
	}
	if !strings.Contains(res.DriverSQL, "status = :1") || len(res.Bindings) != 1 {
		t.Fatalf("unexpected Oracle placeholders: sql=%q bindings=%#v", res.DriverSQL, res.Bindings)
	}
	if _, err := an.ValidateReadOnly("SELECT * FROM dual", "oracle"); err != nil {
		t.Fatalf("Oracle dual query rejected: %v", err)
	}

	// Legitimate complex Oracle: ROWNUM, CONNECT BY PRIOR / START WITH, (+), MINUS,
	// FETCH FIRST 20 ROWS ONLY, alternative q-quotes with single quotes and :not_a_param.
	complexSQL := `
		SELECT e.id,
		       e.name,
		       q'[it's :not_a_param]' AS q1,
		       Q'{brace :not_a_param}' AS q2,
		       q'(paren ) :not_a_param)' AS q3,
		       q'<angle > :not_a_param>' AS q4,
		       q'!bang :not_a_param!' AS q5
		FROM app.employees e, app.departments d
		WHERE e.dept_id = d.id(+)
		  AND e.tenant_id = :tenant_id
		  AND ROWNUM <= 50
		START WITH e.parent_id IS NULL
		CONNECT BY PRIOR e.id = e.parent_id
		MINUS
		SELECT a.id, a.name, 'x', 'x', 'x', 'x', 'x'
		FROM app.archived_employees a
		WHERE a.tenant_id = :tenant_id
		FETCH FIRST 20 ROWS ONLY
	`
	cRes, err := an.ValidateReadOnly(complexSQL, "oracle")
	if err != nil {
		t.Fatalf("complex Oracle query rejected: %v", err)
	}
	if !cRes.IsReadOnly || !cRes.HasWhere || len(cRes.Tables) != 3 {
		t.Fatalf("unexpected complex Oracle analysis: %#v", cRes)
	}
	if cRes.Tables[0] != "app.archived_employees" || cRes.Tables[1] != "app.departments" || cRes.Tables[2] != "app.employees" {
		t.Fatalf("unexpected Oracle tables: %v", cRes.Tables)
	}
	if len(cRes.Bindings) != 2 || cRes.Bindings[0].Name != "tenant_id" || cRes.Bindings[1].Name != "tenant_id" {
		t.Fatalf("unexpected Oracle bindings: %#v (driverSQL=%q)", cRes.Bindings, cRes.DriverSQL)
	}
	if !strings.Contains(cRes.DriverSQL, "q'[it's :not_a_param]'") ||
		!strings.Contains(cRes.DriverSQL, "e.tenant_id = :1") ||
		!strings.Contains(cRes.DriverSQL, "a.tenant_id = :2") {
		t.Fatalf("unexpected Oracle rewritten SQL: %q", cRes.DriverSQL)
	}
	if got := cRes.ColumnDependency("app", "employees", "id"); got != "possible" {
		t.Fatalf("expected lineage status 'possible' for app.employees, got %q", got)
	}

	for _, sql := range []string{
		"SELECT * FROM SYS.USERS",
		"SELECT * FROM SYSTEM.USERS",
		"SELECT * FROM SYS.DUAL",
		"SELECT UTL_HTTP.REQUEST('http://169.254.169.254') FROM dual",
		"INSERT INTO app.orders (order_id) VALUES (1)",
		"SELECT 1 FROM dual; DROP TABLE app.orders",
	} {
		if _, err := an.ValidateReadOnly(sql, "oracle"); err == nil {
			t.Fatalf("expected Oracle SQL to be rejected: %s", sql)
		}
	}
}
