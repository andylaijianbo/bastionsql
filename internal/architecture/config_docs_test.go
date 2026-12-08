package architecture

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"testing"
)

var bastionEnvPattern = regexp.MustCompile(`BASTION_[A-Z0-9_]+`)

// TestConfigEnvVarsDocumented keeps the deployment guide in sync with
// internal/config. Every variable the process reads must appear in the
// environment table, and every documented BASTION_* variable must still be
// read by the process (no stale documentation).
func TestConfigEnvVarsDocumented(t *testing.T) {
	root := repoRoot(t)
	code, err := os.ReadFile(filepath.Join(root, "internal", "config", "config.go"))
	if err != nil {
		t.Fatalf("read config.go: %v", err)
	}
	doc, err := os.ReadFile(filepath.Join(root, "docs", "ops", "deployment.md"))
	if err != nil {
		t.Fatalf("read deployment.md: %v", err)
	}

	codeVars := uniqueMatches(code)
	docVars := uniqueMatches(doc)

	for v := range codeVars {
		if !docVars[v] {
			t.Errorf("%s is read by internal/config but not documented in docs/ops/deployment.md", v)
		}
	}
	for _, v := range sortedKeys(docVars) {
		if !codeVars[v] {
			t.Errorf("%s is documented in docs/ops/deployment.md but not read by internal/config", v)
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
