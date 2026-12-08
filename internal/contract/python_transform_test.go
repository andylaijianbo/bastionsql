package contract

import "testing"

func TestCompilePythonTransform(t *testing.T) {
	ir, err := CompileCapabilityIR("py_orders", APIDefinition{
		API: APIMeta{
			ID: "py_orders", Name: "Python Orders", Kind: KindPythonTransform,
			Method: "GET", Path: "/py/orders", DataSource: "biz",
			Python: &PythonTransformConfig{Script: "def transform(p): return p['rows']"},
		},
		SQL: "SELECT id FROM orders",
	})
	if err != nil {
		t.Fatalf("CompileCapabilityIR: %v", err)
	}
	if ir.SideEffect != "read" || ir.Python == nil || ir.Python.TimeoutMs != 3000 || ir.Python.MaxMemoryMB != 128 {
		t.Fatalf("unexpected compiled IR: %+v", ir)
	}
}

func TestCompilePythonTransformRejectsMissingParts(t *testing.T) {
	base := APIDefinition{
		API: APIMeta{ID: "py", Name: "Py", Kind: KindPythonTransform, Path: "/py", DataSource: "biz"},
		SQL: "SELECT 1",
	}
	if _, err := CompileCapabilityIR("py", base); err == nil {
		t.Fatalf("expected missing python.script to be rejected")
	}
	base.API.Python = &PythonTransformConfig{Script: "def transform(p): return []"}
	base.SQL = ""
	if _, err := CompileCapabilityIR("py", base); err == nil {
		t.Fatalf("expected missing SQL source to be rejected")
	}
}
