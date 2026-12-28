package httpcontrol

import (
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"gopkg.in/yaml.v3"
)

// TestControlRoutesMatchOpenAPISpec keeps api/openapi/control-v1.yaml, the
// published control-plane contract, equal to the routes the handler mounts.
// A route added without documenting it, or a documented route that no longer
// exists, fails here.
func TestControlRoutesMatchOpenAPISpec(t *testing.T) {
	r := chi.NewRouter()
	(&Handler{}).Mount(r)
	var mounted []string
	err := chi.Walk(r, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		// Every mounted route counts, including /oauth, /.well-known and
		// /scim; an earlier /api- and /auth-only filter let those drift.
		route = strings.TrimSuffix(route, "/")
		if !strings.HasSuffix(route, "/*") {
			mounted = append(mounted, method+" "+route)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk routes: %v", err)
	}

	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "api", "openapi", "control-v1.yaml"))
	if err != nil {
		t.Fatalf("read control-v1.yaml: %v", err)
	}
	var spec struct {
		Paths map[string]map[string]any `yaml:"paths"`
	}
	if err := yaml.Unmarshal(raw, &spec); err != nil {
		t.Fatalf("parse control-v1.yaml: %v", err)
	}
	var documented []string
	for path, ops := range spec.Paths {
		for method := range ops {
			switch method {
			case "get", "post", "put", "patch", "delete", "head", "options":
				documented = append(documented, strings.ToUpper(method)+" "+path)
			}
		}
	}

	for _, op := range mounted {
		if !slices.Contains(documented, op) {
			t.Errorf("%s is served but missing from api/openapi/control-v1.yaml", op)
		}
	}
	for _, op := range documented {
		if !slices.Contains(mounted, op) {
			t.Errorf("%s is documented in api/openapi/control-v1.yaml but not served", op)
		}
	}
}
