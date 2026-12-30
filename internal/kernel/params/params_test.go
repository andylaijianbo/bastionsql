package params_test

import (
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
)

func TestValidateDefinitionsAndCoerce(t *testing.T) {
	maxLen := 20
	minQty := 1.0
	defs := []params.ParamDef{
		{Name: "status", Type: "TEXT", Source: "Query", Required: true, Enum: []string{"paid", "pending"}, Pattern: `^[a-z]+$`, MaxLength: &maxLen},
		{Name: "limit", Type: "INTEGER", Source: "Query", Default: 10, Min: &minQty},
	}

	if errs := params.ValidateDefinitions(defs); len(errs) != 0 {
		t.Fatalf("expected no validation errors, got %v", errs)
	}

	out, err := params.CoerceAndValidate(defs, map[string]any{"status": "paid", "limit": "5"})
	if err != nil {
		t.Fatalf("unexpected coerce error: %v", err)
	}
	if out["status"] != "paid" || out["limit"] != int64(5) {
		t.Fatalf("unexpected coerced output: %#v", out)
	}

	if _, err := params.CoerceAndValidate(defs, map[string]any{"status": "invalid"}); err == nil {
		t.Fatal("expected enum rejection")
	}
	if _, err := params.CoerceAndValidate(defs, map[string]any{}); err == nil {
		t.Fatal("expected missing required parameter rejection")
	}
}

func TestValidateDefinitionsRejectsOverlongPatternAndBadRE2(t *testing.T) {
	errs := params.ValidateDefinitions([]params.ParamDef{
		{Name: "p1", Type: "STRING", Pattern: "("},
		{Name: "p2", Type: "STRING", Pattern: strings.Repeat("a", params.MaxPatternLength+1)},
	})
	if len(errs) != 2 {
		t.Fatalf("expected 2 errors, got %v", errs)
	}
}
