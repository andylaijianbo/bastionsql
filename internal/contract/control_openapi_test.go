package contract

import (
	"os"
	"path/filepath"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestControlPlaneOpenAPI31SpecValid(t *testing.T) {
	specPath := filepath.Join("..", "..", "api", "openapi", "control-v1.yaml")
	raw, err := os.ReadFile(specPath)
	if err != nil {
		t.Fatalf("read control-v1.yaml: %v", err)
	}
	if err := ValidateOpenAPI31(raw); err != nil {
		t.Fatalf("control-v1.yaml failed OpenAPI 3.1 validation: %v", err)
	}
}

func TestAuditOpenAPIContract(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "api", "openapi", "control-v1.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	get := doc["paths"].(map[string]any)["/api/v1/audit"].(map[string]any)["get"].(map[string]any)
	full := get["parameters"].([]any)[0].(map[string]any)
	if full["name"] != "full" || full["in"] != "query" || full["schema"].(map[string]any)["type"] != "boolean" {
		t.Fatal("missing full query flag")
	}
	props := get
	for _, key := range []string{"responses", "200", "content", "application/json", "schema", "properties"} {
		props = props[key].(map[string]any)
	}
	for _, field := range []string{"verified", "verifiedAt", "verifyError", "missingGovernanceAudit", "items", "count"} {
		if props[field] == nil {
			t.Errorf("missing audit field %s", field)
		}
	}
}
