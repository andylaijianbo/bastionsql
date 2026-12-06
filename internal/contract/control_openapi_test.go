package contract

import (
	"os"
	"path/filepath"
	"testing"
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
