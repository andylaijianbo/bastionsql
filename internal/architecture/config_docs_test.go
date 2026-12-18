package architecture

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

var bastionEnvPattern = regexp.MustCompile(`BASTION_[A-Z0-9_]+`)

// TestConfigEnvVarsDocumented keeps the deployment guide in sync with the
// BASTION_* variables the server (internal/config) and the CLI (internal/cli)
// read. Every variable read must be documented, and every documented variable
// must still be read (no stale documentation).
func TestConfigEnvVarsDocumented(t *testing.T) {
	root := repoRoot(t)
	sources := []string{filepath.Join(root, "internal", "config", "config.go")}
	cliFiles, err := filepath.Glob(filepath.Join(root, "internal", "cli", "*.go"))
	if err != nil {
		t.Fatalf("list internal/cli: %v", err)
	}
	for _, f := range cliFiles {
		if !strings.HasSuffix(f, "_test.go") {
			sources = append(sources, f)
		}
	}
	codeVars := map[string]bool{}
	for _, f := range sources {
		code, err := os.ReadFile(f)
		if err != nil {
			t.Fatalf("read %s: %v", f, err)
		}
		for v := range uniqueMatches(code) {
			codeVars[v] = true
		}
	}
	doc, err := os.ReadFile(filepath.Join(root, "docs", "ops", "deployment.md"))
	if err != nil {
		t.Fatalf("read deployment.md: %v", err)
	}
	docVars := uniqueMatches(doc)

	for _, v := range sortedKeys(codeVars) {
		if !docVars[v] {
			t.Errorf("%s is read by internal/config or internal/cli but not documented in docs/ops/deployment.md", v)
		}
	}
	for _, v := range sortedKeys(docVars) {
		if !codeVars[v] {
			t.Errorf("%s is documented in docs/ops/deployment.md but not read by internal/config or internal/cli", v)
		}
	}
}

func uniqueMatches(src []byte) map[string]bool {
	out := map[string]bool{}
	for _, m := range bastionEnvPattern.FindAll(src, -1) {
		out[string(m)] = true
	}
	return out
}

func sortedKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
