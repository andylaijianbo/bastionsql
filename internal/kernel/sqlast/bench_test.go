package sqlast

import "testing"

func BenchmarkSQLASTRewritePlaceholders(b *testing.B) {
	query := `SELECT id, order_no, customer_email, status, total_cents FROM orders WHERE status = :status AND region = :region AND total_cents >= :min_total ORDER BY id ASC`
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, _, err := RewritePlaceholders(query, "postgresql"); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkSQLASTAnalyzeCacheHitPG(b *testing.B) {
	a, err := NewAnalyzer(1024, 2)
	if err != nil {
		b.Fatal(err)
	}
	if _, err := a.Warmup(); err != nil {
		b.Fatal(err)
	}
	query := `SELECT id, order_no, status, total_cents FROM orders WHERE status = :status AND region = :region`
	if _, err := a.ValidateReadOnly(query, "postgresql"); err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := a.ValidateReadOnly(query, "postgresql"); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkSQLASTAnalyzeCacheHitMySQL(b *testing.B) {
	a, err := NewAnalyzer(1024, 2)
	if err != nil {
		b.Fatal(err)
	}
	query := `SELECT id, order_no, status, total_cents FROM orders WHERE status = :status`
	if _, err := a.ValidateReadOnly(query, "mysql"); err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := a.ValidateReadOnly(query, "mysql"); err != nil {
			b.Fatal(err)
		}
	}
}
