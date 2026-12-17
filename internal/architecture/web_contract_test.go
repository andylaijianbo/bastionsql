package architecture

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/bastionsql/bastionsql/internal/kernel/environment"
)

var webReleaseEnvironments = regexp.MustCompile(`export const releaseEnvironments = \[([^\]]*)\] as const`)

// TestWebEnvironmentsMatchKernel keeps the web client's environment list equal
// to internal/kernel/environment, so the UI never offers or rejects an
// environment the server treats differently.
func TestWebEnvironmentsMatchKernel(t *testing.T) {
	src, err := os.ReadFile(filepath.Join(repoRoot(t), "web", "src", "api", "client.ts"))
	if err != nil {
		t.Fatalf("read web/src/api/client.ts: %v", err)
	}
	m := webReleaseEnvironments.FindSubmatch(src)
	if m == nil {
		t.Fatal("web/src/api/client.ts must declare `export const releaseEnvironments = [...] as const`")
	}
	var web []string
	for _, item := range strings.Split(string(m[1]), ",") {
		if item = strings.Trim(strings.TrimSpace(item), `"'`); item != "" {
			web = append(web, item)
		}
	}
	if !slices.Equal(web, environment.All()) {
		t.Fatalf("web releaseEnvironments = %v, kernel/environment.All() = %v", web, environment.All())
	}
}
