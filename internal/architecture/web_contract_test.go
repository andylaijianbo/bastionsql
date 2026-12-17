package architecture

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/kernel/environment"
)

// webConstList reads `export const <name> = [...] as const` from the web
// client, the single web-side declaration of a server-owned vocabulary.
func webConstList(t *testing.T, name string) []string {
	t.Helper()
	src, err := os.ReadFile(filepath.Join(repoRoot(t), "web", "src", "api", "client.ts"))
	if err != nil {
		t.Fatalf("read web/src/api/client.ts: %v", err)
	}
	m := regexp.MustCompile(`export const ` + name + ` = \[([^\]]*)\] as const`).FindSubmatch(src)
	if m == nil {
		t.Fatalf("web/src/api/client.ts must declare `export const %s = [...] as const`", name)
	}
	var out []string
	for _, item := range strings.Split(string(m[1]), ",") {
		if item = strings.Trim(strings.TrimSpace(item), `"'`); item != "" {
			out = append(out, item)
		}
	}
	return out
}

// TestWebEnvironmentsMatchKernel keeps the web client's environment list equal
// to internal/kernel/environment, so the UI never offers or rejects an
// environment the server treats differently.
func TestWebEnvironmentsMatchKernel(t *testing.T) {
	if web := webConstList(t, "releaseEnvironments"); !slices.Equal(web, environment.All()) {
		t.Fatalf("web releaseEnvironments = %v, kernel/environment.All() = %v", web, environment.All())
	}
}

// TestWebAPIKindsMatchContract keeps the web client's API kind list equal to
// the contract's capability kinds.
func TestWebAPIKindsMatchContract(t *testing.T) {
	want := []string{
		string(contract.KindSQLRead), string(contract.KindSQLWrite), string(contract.KindHTTPUpstream),
		string(contract.KindPythonTransform), string(contract.KindWorkflow),
	}
	web := webConstList(t, "apiKinds")
	slices.Sort(web)
	slices.Sort(want)
	if !slices.Equal(web, want) {
		t.Fatalf("web apiKinds = %v, contract kinds = %v", web, want)
	}
}
