package sqlast_test

import (
	"sync"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
)

func TestRewritePlaceholdersPreservesCastsStringsAndComments(t *testing.T) {
	sql := `
		/* outer /* nested :ignored */ comment */
		SELECT order_id, amount::numeric, ':not_a_param' AS literal, $$:also_ignored$$ AS dq
		FROM orders
		WHERE status = :status AND tenant_id = :tenant_id AND status <> :status
	`
	pgSQL, bindings, err := sqlast.RewritePlaceholders(sql, "postgresql")
	if err != nil {
		t.Fatalf("RewritePlaceholders pg error: %v", err)
	}
	if len(bindings) != 2 || bindings[0].Name != "status" || bindings[1].Name != "tenant_id" {
		t.Fatalf("unexpected pg bindings: %#v", bindings)
	}
	if !containsAll(pgSQL, []string{"amount::numeric", "':not_a_param'", "$$:also_ignored$$", "$1", "$2"}) {
		t.Fatalf("unexpected rewritten PG SQL: %s", pgSQL)
	}

	mySQL, myBindings, err := sqlast.RewritePlaceholders("SELECT * FROM `orders` WHERE status = :status AND id > :min_id", "mysql")
	if err != nil {
		t.Fatalf("RewritePlaceholders mysql error: %v", err)
	}
	if len(myBindings) != 2 || !containsAll(mySQL, []string{"`orders`", "status = ?", "id > ?"}) {
		t.Fatalf("unexpected rewritten MySQL SQL: %s, bindings=%#v", mySQL, myBindings)
	}
}

func TestAnalyzerSecurityMatrixPGAndMySQL(t *testing.T) {
	an, err := sqlast.NewAnalyzer(256, 4)
	if err != nil {
		t.Fatalf("NewAnalyzer failed: %v", err)
	}
	if _, err := an.Warmup(); err != nil {
		t.Fatalf("Warmup failed: %v", err)
	}

	// Valid PG SELECT with :param and ::text cast
	res, err := an.ValidateReadOnly("SELECT order_id, amount::text FROM public.orders WHERE status = :status;", "postgresql")
	if err != nil || !res.IsReadOnly || !res.HasWhere || len(res.Tables) != 1 || res.Tables[0] != "public.orders" {
		t.Fatalf("expected valid PG read-only query, got res=%#v err=%v", res, err)
	}

	// Valid MySQL SELECT
	resMy, err := an.ValidateReadOnly("SELECT order_id FROM `orders` WHERE status = :status", "mysql")
	if err != nil || !resMy.IsReadOnly || len(resMy.Tables) != 1 || resMy.Tables[0] != "orders" {
		t.Fatalf("expected valid MySQL read-only query, got res=%#v err=%v", resMy, err)
	}

	// Rejection matrix
	rejectCases := []struct {
		name    string
		dialect string
		sql     string
	}{
		{"pg multi-statement", "postgresql", "SELECT 1; DROP TABLE orders;"},
		{"pg locking clause", "postgresql", "SELECT * FROM orders WHERE status = :status FOR UPDATE"},
		{"pg data modifying CTE", "postgresql", "WITH d AS (DELETE FROM orders WHERE order_id = :id RETURNING *) SELECT * FROM d"},
		{"pg side-effect pg_sleep", "postgresql", "SELECT pg_sleep(1), order_id FROM orders"},
		{"pg select into", "postgresql", "SELECT * INTO temp_orders FROM orders"},
		{"pg insert rejected in read-only", "postgresql", "INSERT INTO orders (order_id) VALUES (:id)"},
		{"pg unterminated string", "postgresql", "SELECT * FROM orders WHERE status = 'paid"},
		{"mysql multi-statement", "mysql", "SELECT 1; DELETE FROM orders"},
		{"mysql for update", "mysql", "SELECT * FROM orders WHERE status = :status FOR UPDATE"},
		{"mysql select into outfile", "mysql", "SELECT * FROM orders INTO OUTFILE '/tmp/out.csv'"},
		{"mysql benchmark", "mysql", "SELECT benchmark(100000, md5('a')) FROM orders"},
		{"mysql load_file", "mysql", "SELECT load_file('/etc/passwd')"},
	}

	for _, tc := range rejectCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := an.ValidateReadOnly(tc.sql, tc.dialect); err == nil {
				t.Fatalf("expected rejection for %s (%s)", tc.name, tc.sql)
			}
		})
	}

	// Write validation accepts single DML and rejects DDL/multi-statement
	if w, err := an.ValidateSingleWrite("UPDATE inventory SET stock_qty = stock_qty + :delta WHERE sku = :sku RETURNING sku", "postgresql"); err != nil || w.StatementType != "UPDATE" {
		t.Fatalf("expected valid single UPDATE, got w=%#v err=%v", w, err)
	}
	if _, err := an.ValidateSingleWrite("DROP TABLE inventory", "postgresql"); err == nil {
		t.Fatal("expected DROP TABLE to be rejected by ValidateSingleWrite")
	}
}

func TestAnalyzerConcurrentStress(t *testing.T) {
	an, err := sqlast.NewAnalyzer(16, 4)
	if err != nil {
		t.Fatalf("NewAnalyzer failed: %v", err)
	}
	_, _ = an.Warmup()

	var wg sync.WaitGroup
	errs := make(chan error, 50)
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			dialect := "postgresql"
			sql := "SELECT order_id, amount FROM orders WHERE status = :status"
			if idx%2 == 1 {
				dialect = "mysql"
			}
			if _, err := an.ValidateReadOnly(sql, dialect); err != nil {
				errs <- err
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent ValidateReadOnly failed: %v", err)
	}
}

func containsAll(haystack string, needles []string) bool {
	for _, n := range needles {
		if !containsStr(haystack, n) {
			return false
		}
	}
	return true
}

func containsStr(s, sub string) bool {
	return len(sub) == 0 || (len(s) >= len(sub) && indexStr(s, sub) >= 0)
}

func indexStr(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}
