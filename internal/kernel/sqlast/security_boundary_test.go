package sqlast

import "testing"

func TestLineCommentTerminatesAtCarriageReturn(t *testing.T) {
	a, err := NewAnalyzer(64, 2)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}

	// SQL Server / Trino (and standard SQL lexers) end -- comments at CR as well as LF.
	// If our lexer keeps scanning until \n, the hidden suffix appears commented out to
	// the analyzer while the database executes it outside the comment.
	bypasses := []struct {
		dialect string
		sql     string
	}{
		{"sqlserver", "SELECT 1 --x\r) AS bastion_bounded; DELETE FROM dbo.target; --"},
		{"sqlserver", "SELECT 1 --x\r UNION ALL SELECT * FROM sys.objects --"},
		{"sqlserver", "SELECT 1 --x\r FOR UPDATE --"},
		{"trino", "SELECT 1 --x\r UNION ALL SELECT * FROM system.runtime.nodes --"},
		{"oracle", "SELECT 1 FROM dual --x\r UNION ALL SELECT * FROM sys.dual --"},
	}
	for _, tc := range bypasses {
		an, err := a.ValidateReadOnly(tc.sql, tc.dialect)
		if err == nil {
			t.Fatalf("CR line-comment bypass accepted for %s: %q -> driverSQL=%q tables=%v", tc.dialect, tc.sql, an.DriverSQL, an.Tables)
		}
	}

	// Placeholder after a CR-terminated line comment must be rewritten, not swallowed.
	driverSQL, bindings, err := RewritePlaceholders("SELECT a -- note\rend FROM t WHERE x = :p", "postgresql")
	if err != nil {
		t.Fatalf("RewritePlaceholders with CR comment failed: %v", err)
	}
	if len(bindings) != 1 || bindings[0].Name != "p" {
		t.Fatalf("placeholder after CR line comment lost: driverSQL=%q bindings=%+v", driverSQL, bindings)
	}
}

func TestCTENameCannotStripQualifiedSystemTables(t *testing.T) {
	a, err := NewAnalyzer(64, 2)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}
	cases := []struct {
		dialect string
		sql     string
	}{
		{"sqlserver", "WITH [sys.objects] AS (SELECT 1 AS x) SELECT o.name FROM sys.objects o"},
		{"sqlserver", `WITH "sys.objects" AS (SELECT 1 AS x) SELECT o.name FROM sys.objects o`},
		{"trino", `WITH "system.runtime.nodes" AS (SELECT 1 AS x) SELECT * FROM system.runtime.nodes`},
		{"trino", `WITH "catalog.system.runtime.nodes" AS (SELECT 1 AS x) SELECT * FROM catalog.system.runtime.nodes`},
		{"oracle", `WITH "sys.v_$database" AS (SELECT 1 AS x) SELECT * FROM sys.v_$database`},
	}
	for _, tc := range cases {
		an, err := a.ValidateReadOnly(tc.sql, tc.dialect)
		if err == nil {
			t.Fatalf("qualified CTE hid real system table for %s: %q (tables=%v)", tc.dialect, tc.sql, an.Tables)
		}
	}

	// Legitimate unqualified CTE still parses and is removed from Tables metadata.
	ok, err := a.ValidateReadOnly("WITH recent AS (SELECT id FROM orders) SELECT r.id FROM recent r JOIN customers c ON c.id = r.id", "sqlserver")
	if err != nil {
		t.Fatalf("benign CTE rejected: %v", err)
	}
	for _, tbl := range ok.Tables {
		if tbl == "recent" {
			t.Fatalf("unqualified CTE name leaked into Tables: %v", ok.Tables)
		}
	}
}

func TestSQLServerSystemTableFunctionsRejected(t *testing.T) {
	a, err := NewAnalyzer(64, 2)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}
	for _, q := range []string{
		"SELECT * FROM sys.dm_exec_sql_text(0)",
		"SELECT * FROM sys.dm_exec_query_plan(0)",
		"SELECT * FROM sys.dm_exec_requests",
		"SELECT * FROM master.sys.dm_exec_sessions",
	} {
		if an, err := a.ValidateReadOnly(q, "sqlserver"); err == nil {
			t.Fatalf("system DMV/TVF allowed: %q tables=%v", q, an.Tables)
		}
	}
}

func TestNativePositionalParametersRejected(t *testing.T) {
	a, err := NewAnalyzer(64, 2)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}
	// Mixing native $1 with named :id collapses them onto $1, and native $1
	// collides with the read wrapper's appended LIMIT $N argument.
	reject := []struct{ dialect, sql string }{
		{"postgresql", "SELECT a FROM t WHERE tenant = $1 AND id = :id"},
		{"postgresql", "SELECT a FROM t WHERE x = $1"},
		{"postgresql", "SELECT a FROM t WHERE x = $12"},
		{"oracle", "SELECT a FROM t WHERE x = :1 AND y = :name"},
		{"oracle", "SELECT a FROM t WHERE x = :12"},
	}
	for _, tc := range reject {
		if an, err := a.ValidateReadOnly(tc.sql, tc.dialect); err == nil {
			t.Fatalf("native positional bind accepted for %s: %q -> driverSQL=%q bindings=%+v", tc.dialect, tc.sql, an.DriverSQL, an.Bindings)
		}
	}

	// Inside literals/comments/identifiers these character sequences are ordinary text.
	allow := []struct{ dialect, sql string }{
		{"postgresql", "SELECT '$1 is literal' AS s FROM t WHERE id = :id"},
		{"postgresql", "SELECT $tag$$1 inside dollar quote$tag$ AS s FROM t WHERE id = :id"},
		{"postgresql", "SELECT a FROM t WHERE note = 'x' /* $1 */ AND id = :id"},
		{"postgresql", "SELECT col$1 FROM t WHERE id = :id"},
		{"oracle", "SELECT ':1 literal' FROM dual WHERE x = :name"},
	}
	for _, tc := range allow {
		if an, err := a.ValidateReadOnly(tc.sql, tc.dialect); err != nil {
			t.Fatalf("false positive on non-bind text (%s %q): %v (analysis=%+v)", tc.dialect, tc.sql, err, an)
		}
	}
}
