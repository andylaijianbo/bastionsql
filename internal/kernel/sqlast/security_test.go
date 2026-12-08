package sqlast

import "testing"

func TestSecuritySQLASTAndRewrite(t *testing.T) {
	a, err := NewAnalyzer(64, 2)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}

	rejectedReads := []struct {
		dialect string
		sql     string
	}{
		{"postgresql", "SELECT 1; DROP TABLE users"},
		{"postgresql", "WITH d AS (DELETE FROM orders RETURNING id) SELECT * FROM d"},
		{"postgresql", "SELECT * INTO backup_orders FROM orders"},
		{"postgresql", "SELECT * FROM orders FOR UPDATE"},
		{"postgresql", "SELECT pg_sleep(5)"},
		{"mysql", "SELECT 1; DELETE FROM orders"},
		{"mysql", "SELECT * FROM orders FOR UPDATE"},
		{"sqlite", "SELECT 1; DROP TABLE orders"},
		{"sqlite", "WITH u AS (UPDATE orders SET status='x' RETURNING id) SELECT * FROM u"},
	}
	for _, tc := range rejectedReads {
		if an, err := a.ValidateReadOnly(tc.sql, tc.dialect); err == nil {
			t.Fatalf("expected read-only rejection for %s %q, got %+v", tc.dialect, tc.sql, an)
		}
	}

	// Dollar-quoted strings and nested block comments containing semicolons or :params must not trip stacked/rewrite checks.
	pgSQL := "/* outer /* :ignored */ still comment */ SELECT id, $tag$; :not_a_param$tag$ AS literal FROM orders WHERE id = :order_id AND note <> ':literal';"
	if _, err := a.ValidateReadOnly(pgSQL, "postgresql"); err != nil {
		t.Fatalf("ValidateReadOnly PG dollar-quote + nested comment failed: %v", err)
	}
	drv, bindings, err := RewritePlaceholders(pgSQL, "postgresql")
	if err != nil {
		t.Fatalf("RewritePlaceholders PG: %v", err)
	}
	if len(bindings) != 1 || bindings[0].Name != "order_id" {
		t.Fatalf("expected single binding order_id, got %+v (sql=%s)", bindings, drv)
	}
	clean, err := StripTrailingSemicolon("SELECT 1;   ", "sqlite")
	if err != nil || clean != "SELECT 1" {
		t.Fatalf("StripTrailingSemicolon = (%q, %v), want (%q, nil)", clean, err, "SELECT 1")
	}
	if _, err := a.ValidateSingleWrite("INSERT INTO orders (id) VALUES (:id); DELETE FROM orders", "postgresql"); err == nil {
		t.Fatalf("expected multi-statement write rejection")
	}
}
