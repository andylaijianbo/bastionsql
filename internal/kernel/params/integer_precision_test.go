package params_test

import (
	"encoding/json"
	"math"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
)

func TestIntegerCoercionPreservesExactPrecisionAndBounds(t *testing.T) {
	defs := []params.ParamDef{{Name: "id", Type: "INTEGER", Source: "BODY", Required: true}}
	okCases := []struct {
		in   any
		want int64
	}{
		{json.Number("9007199254740993"), 9007199254740993}, // 2^53 + 1
		{json.Number("1e3"), 1000},
		{json.Number("100.0"), 100},
		{"9007199254740993", 9007199254740993},
		{int64(9223372036854775807), 9223372036854775807}, // math.MaxInt64
		{float64(-9007199254740992), -9007199254740992},
	}
	for _, tc := range okCases {
		out, err := params.CoerceAndValidate(defs, map[string]any{"id": tc.in})
		if err != nil {
			t.Fatalf("CoerceAndValidate(%v) failed: %v", tc.in, err)
		}
		if got, ok := out["id"].(int64); !ok || got != tc.want {
			t.Fatalf("CoerceAndValidate(%v) = %#v, want int64(%d)", tc.in, out["id"], tc.want)
		}
	}

	reject := []any{
		json.Number("9223372036854775808"),  // 2^63 overflows int64
		json.Number("-9223372036854775809"), // below math.MinInt64
		json.Number("1.5"),
		json.Number("3/2"),
		float64(math.MaxInt64), // float64(math.MaxInt64) rounds to 2^63 which overflows
	}
	for _, in := range reject {
		if out, err := params.CoerceAndValidate(defs, map[string]any{"id": in}); err == nil {
			t.Fatalf("expected integer coercion rejection for %v, got %#v", in, out["id"])
		}
	}
}
