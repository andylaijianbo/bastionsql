package sqlast

import (
	"strings"
	"testing"
	"time"
)

// Regression tests for hand-written analyzer bugs found by fuzz and
// differential testing (fuzz_test.go, tests/integration/analyzer_differential_integration_test.go).

func TestSQLServerNestedCommentCannotDesyncStringLiteral(t *testing.T) {
	a := newTestAnalyzer(t)
	// T-SQL nests block comments: the engine ends this comment at the second
	// "*/", so the "string literal" seen by a non-nesting lexer is executable
	// code that closes the bastion_bounded wrapper and runs a DELETE.
	bypass := "SELECT 1 AS a /* /* */ ' */ AS a) x; DELETE FROM dbo.t; SELECT * FROM (SELECT 1 AS b --'"
	if an, err := a.ValidateReadOnly(bypass, "sqlserver"); err == nil {
		t.Fatalf("nested-comment desync accepted: driverSQL=%q", an.DriverSQL)
	}
	// Placeholder rewriting must follow the engine's nested comment boundary.
	driverSQL, bindings, err := RewritePlaceholders("SELECT 1 /* /* */ :hidden */ AS a WHERE 1 = :p", "sqlserver")
	if err != nil {
		t.Fatalf("RewritePlaceholders: %v", err)
	}
	if len(bindings) != 1 || bindings[0].Name != "p" {
		t.Fatalf("nested comment placeholder handling: driverSQL=%q bindings=%+v", driverSQL, bindings)
	}
}

func TestSQLServerBatchStatementsWithoutSemicolonRejected(t *testing.T) {
	a := newTestAnalyzer(t)
	// T-SQL does not require ';' between statements.
	for _, q := range []string{
		"SELECT 1 AS a WAITFOR DELAY '00:10:00'",
		"SELECT 1 AS a SHUTDOWN WITH NOWAIT",
		"SELECT 1 AS a DBCC DROPCLEANBUFFERS",
		"SELECT 1 AS a KILL 52",
		"SELECT 1 AS a DECLARE @x INT",
		"SELECT 1 AS a BACKUP DATABASE master TO DISK = 'x'",
		"SELECT 1 AS a DENY SELECT ON dbo.t TO public",
		"SELECT 1 AS a RECONFIGURE",
		"SELECT 1 AS a IF 1 = 1 PRINT 'x'",
	} {
		if _, err := a.ValidateReadOnly(q, "sqlserver"); err == nil {
			t.Errorf("T-SQL batch statement accepted: %q", q)
		}
	}
	// Dotted and quoted uses stay allowed.
	for _, q := range []string{
		"SELECT t.[open], t.[close] FROM dbo.t AS t",
		"SELECT * FROM dbo.t OPTION (USE HINT ('DISABLE_OPTIMIZED_NESTED_LOOP'))",
	} {
		if _, err := a.ValidateReadOnly(q, "sqlserver"); err != nil {
			t.Errorf("valid SELECT rejected: %q: %v", q, err)
		}
	}
}

func TestSequenceAdvanceRejectedInReadOnly(t *testing.T) {
	a := newTestAnalyzer(t)
	for _, tc := range []struct{ dialect, sql string }{
		{"oracle", "SELECT order_seq.NEXTVAL FROM dual"},
		{"oracle", "SELECT app.order_seq.nextval AS id FROM dual"},
		{"sqlserver", "SELECT NEXT VALUE FOR dbo.order_seq AS id"},
	} {
		an, err := a.ValidateReadOnly(tc.sql, tc.dialect)
		if err == nil || len(an.SideEffectFunctions) == 0 {
			t.Errorf("sequence advance accepted for %s: %q (err=%v)", tc.dialect, tc.sql, err)
		}
	}
	for _, tc := range []struct{ dialect, sql string }{
		{"oracle", "SELECT order_seq.CURRVAL FROM dual"},
		{"oracle", `SELECT "NEXTVAL" FROM t`},
		{"sqlserver", "SELECT [next], value FROM dbo.t"},
	} {
		if _, err := a.ValidateReadOnly(tc.sql, tc.dialect); err != nil {
			t.Errorf("valid SELECT rejected for %s: %q: %v", tc.dialect, tc.sql, err)
		}
	}
}

func TestRepeatedSelectKeywordsAnalyzeInLinearTime(t *testing.T) {
	a := newTestAnalyzer(t)
	// hasSelectInto used to rescan to the end of the input from every SELECT,
	// which took seconds for ~200 KB of "SELECT SELECT ...".
	q := strings.Repeat("SELECT ", 36000)
	for _, d := range []string{"sqlserver", "oracle", "trino"} {
		start := time.Now()
		_, _ = a.ValidateReadOnly(q, d)
		if el := time.Since(start); el > 1500*time.Millisecond {
			t.Errorf("%s: analysis of repeated SELECT took %v", d, el)
		}
	}
}

func newTestAnalyzer(t *testing.T) *Analyzer {
	t.Helper()
	a, err := NewAnalyzer(256, 2)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}
	return a
}
