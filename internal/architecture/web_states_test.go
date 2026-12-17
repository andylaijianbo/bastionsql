package architecture

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// TestWebLifecycleStatesMatchStore keeps the web client's candidate and
// access-request state lists equal to the constants in store/states.go.
// Constants are collected by name prefix, so a state added on the server
// without its web mirror fails here.
func TestWebLifecycleStatesMatchStore(t *testing.T) {
	f, err := parser.ParseFile(token.NewFileSet(), filepath.Join(repoRoot(t), "internal", "store", "states.go"), nil, 0)
	if err != nil {
		t.Fatalf("parse store/states.go: %v", err)
	}
	byPrefix := map[string][]string{}
	ast.Inspect(f, func(n ast.Node) bool {
		spec, ok := n.(*ast.ValueSpec)
		if !ok {
			return true
		}
		for i, name := range spec.Names {
			lit, ok := spec.Values[i].(*ast.BasicLit)
			if !ok {
				continue
			}
			v, _ := strconv.Unquote(lit.Value)
			for _, prefix := range []string{"Candidate", "AccessRequest"} {
				if strings.HasPrefix(name.Name, prefix) {
					byPrefix[prefix] = append(byPrefix[prefix], v)
				}
			}
		}
		return true
	})
	for prefix, webName := range map[string]string{"Candidate": "candidateStates", "AccessRequest": "accessRequestStates"} {
		want, web := byPrefix[prefix], webConstList(t, webName)
		slices.Sort(want)
		slices.Sort(web)
		if len(want) == 0 || !slices.Equal(web, want) {
			t.Errorf("web %s = %v, store %s* constants = %v", webName, web, prefix, want)
		}
	}
}
