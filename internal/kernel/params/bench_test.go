package params_test

import (
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
)

func BenchmarkCoerceAndValidateRegex(b *testing.B) {
	maxLen := 32
	defs := []params.ParamDef{
		{Name: "status", Type: "STRING", Source: "Query", Required: true, Enum: []string{"paid", "pending", "shipped"}, Pattern: `^[a-z0-9_-]{3,32}$`, MaxLength: &maxLen},
		{Name: "region", Type: "STRING", Source: "Query", Pattern: `^[a-z]{2}-[a-z]{4,10}$`, Default: "cn-east"},
		{Name: "limit", Type: "INTEGER", Source: "Query", Default: 20},
	}
	raw := map[string]any{"status": "paid", "region": "cn-east", "limit": "25"}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := params.CoerceAndValidate(defs, raw); err != nil {
			b.Fatal(err)
		}
	}
}
