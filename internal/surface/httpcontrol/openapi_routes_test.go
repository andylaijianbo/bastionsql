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

// documentedOps lists "METHOD /path" for every operation in an OpenAPI file.
func documentedOps(t *testing.T, file string) []string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "api", "openapi", file))
	if err != nil {
		t.Fatalf("read %s: %v", file, err)
	}
	var spec struct {
		Paths map[string]map[string]any `yaml:"paths"`
	}
	if err := yaml.Unmarshal(raw, &spec); err != nil {
		t.Fatalf("parse %s: %v", file, err)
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
	return documented
}

// TestControlRoutesMatchOpenAPISpec keeps the published control-plane
// contracts equal to the routes the handler mounts: /api/v2 routes against
// api/openapi/control-v2.yaml, every other route (/api/v1, /auth, /oauth,
// /scim, /.well-known) against control-v1.yaml. A route added without
// documenting it, or a documented route that no longer exists, fails here.
func TestControlRoutesMatchOpenAPISpec(t *testing.T) {
	r := chi.NewRouter()
	(&Handler{}).Mount(r)
	mounted := map[string][]string{"control-v1.yaml": nil, "control-v2.yaml": nil}
	err := chi.Walk(r, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		// Every mounted route counts, including /oauth, /.well-known and
		// /scim; an earlier /api- and /auth-only filter let those drift.
		route = strings.TrimSuffix(route, "/")
		if strings.HasSuffix(route, "/*") {
			return nil
		}
		file := "control-v1.yaml"
		if strings.HasPrefix(route, "/api/v2/") {
			file = "control-v2.yaml"
		}
		mounted[file] = append(mounted[file], method+" "+route)
		return nil
	})
	if err != nil {
		t.Fatalf("walk routes: %v", err)
	}

	for file, ops := range mounted {
		documented := documentedOps(t, file)
		for _, op := range ops {
			if !slices.Contains(documented, op) {
				t.Errorf("%s is served but missing from api/openapi/%s", op, file)
			}
		}
		for _, op := range documented {
			if !slices.Contains(ops, op) {
				t.Errorf("%s is documented in api/openapi/%s but not served", op, file)
			}
		}
	}
}
