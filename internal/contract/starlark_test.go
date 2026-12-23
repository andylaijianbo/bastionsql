package contract

import (
	"strings"
	"testing"
)

func TestCompileStarlarkTransform(t *testing.T) {
	ir, err := CompileCapabilityIR("sl_orders", APIDefinition{
		API: APIMeta{
			ID: "sl_orders", Name: "Starlark Orders", Kind: KindStarlarkTransform,
			Method: "GET", Path: "/sl/orders", DataSource: "biz",
			Starlark: &StarlarkTransformConfig{Script: "def transform(p): return p['rows']"},
			Query: &QueryConfig{
				Filters: []FilterField{{Name: "status", Column: "status", Type: "STRING", Operators: []string{"eq"}}},
			},
		},
		SQL: "SELECT id, status FROM orders",
	})
	if err != nil {
		t.Fatalf("CompileCapabilityIR: %v", err)
	}
	if ir.SideEffect != "read" || ir.Starlark == nil || ir.Starlark.TimeoutMs != DefaultTimeoutMs || ir.Starlark.MaxSteps != DefaultStarlarkMaxSteps {
		t.Fatalf("unexpected compiled IR: %+v", ir)
	}
	if ir.Query == nil || len(ir.Query.Filters) != 1 {
		t.Fatalf("expected query filters to be preserved: %+v", ir.Query)
	}
}

func TestCompileStarlarkTransformCapsAndValidation(t *testing.T) {
	ir, err := CompileCapabilityIR("sl_caps", APIDefinition{
		API: APIMeta{
			ID: "sl_caps", Name: "Caps", Kind: KindStarlarkTransform,
			Path: "/sl/caps", DataSource: "biz",
			Starlark: &StarlarkTransformConfig{
				Script:    "def transform(p): return []",
				MaxSteps:  MaxStarlarkSteps + 500,
				TimeoutMs: MaxAllowedTimeoutMs + 5000,
			},
		},
		SQL: "SELECT 1",
	})
	if err != nil {
		t.Fatalf("CompileCapabilityIR: %v", err)
	}
	if ir.Starlark.MaxSteps != MaxStarlarkSteps || ir.Starlark.TimeoutMs != MaxAllowedTimeoutMs {
		t.Fatalf("expected capped limits, got %+v", ir.Starlark)
	}

	base := APIDefinition{
		API: APIMeta{ID: "sl", Name: "SL", Kind: KindStarlarkTransform, Path: "/sl", DataSource: "biz"},
		SQL: "SELECT 1",
	}
	if _, err := CompileCapabilityIR("sl", base); err == nil {
		t.Fatal("expected missing starlark.script to be rejected")
	}
	base.API.Starlark = &StarlarkTransformConfig{Script: "def transform(p): return []"}
	base.SQL = ""
	if _, err := CompileCapabilityIR("sl", base); err == nil {
		t.Fatal("expected missing SQL source to be rejected")
	}
	base.SQL = "SELECT 1"
	base.API.Starlark.Script = strings.Repeat("a", 64*1024+1)
	if _, err := CompileCapabilityIR("sl", base); err == nil {
		t.Fatal("expected oversized starlark.script to be rejected")
	}
}
