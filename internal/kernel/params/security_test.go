package params

import (
	"math"
	"strings"
	"testing"
)

func TestSecurityParamValidationAndCoercion(t *testing.T) {
	tooLong := strings.Repeat("a", MaxPatternLength+1)
	if errs := ValidateDefinitions([]ParamDef{{Name: "code", Type: "STRING", Pattern: tooLong}}); len(errs) == 0 {
		t.Fatalf("expected error for oversized regex pattern (>%d)", MaxPatternLength)
	}
	if errs := ValidateDefinitions([]ParamDef{{Name: "code", Type: "STRING", Pattern: "[unclosed"}}); len(errs) == 0 {
		t.Fatalf("expected error for invalid regex")
	}

	defs := []ParamDef{
		{Name: "limit", Type: "INTEGER", Source: "QUERY", Default: 20},
		{Name: "status", Type: "STRING", Source: "QUERY", Required: true, Enum: []string{"paid", "pending"}},
		{Name: "ratio", Type: "NUMBER", Source: "QUERY"},
		{Name: "active", Type: "BOOLEAN", Source: "QUERY"},
	}

	if _, err := CoerceAndValidate(defs, map[string]any{}); err == nil {
		t.Fatalf("expected error when required param missing")
	}
	if _, err := CoerceAndValidate(defs, map[string]any{"status": "shipped"}); err == nil {
		t.Fatalf("expected error on enum mismatch")
	}
	if _, err := CoerceAndValidate(defs, map[string]any{"status": "paid", "ratio": math.NaN()}); err == nil {
		t.Fatalf("expected error on NaN numeric value")
	}
	if _, err := CoerceAndValidate(defs, map[string]any{"status": "paid", "ratio": math.Inf(1)}); err == nil {
		t.Fatalf("expected error on +Inf numeric value")
	}

	got, err := CoerceAndValidate(defs, map[string]any{"status": "paid", "active": "true", "ratio": "3.5"})
	if err != nil {
		t.Fatalf("CoerceAndValidate valid: %v", err)
	}
	if got["limit"] != int64(20) || got["active"] != true || got["ratio"] != 3.5 {
		t.Fatalf("unexpected coerced map: %+v", got)
	}
}
