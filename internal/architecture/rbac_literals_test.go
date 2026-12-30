package architecture

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
)

// TestNoRawPermissionLiterals requires production code to reference
// rbac.Perm* constants instead of repeating permission identifiers. Human
// messages containing a permission name are not exact literals and are
// unaffected. Tests may use raw strings for fixtures.
func TestNoRawPermissionLiterals(t *testing.T) {
	root := repoRoot(t)
	permissions := map[string]bool{}
	for _, p := range rbac.PermissionKeys() {
		permissions[p] = true
	}
	err := filepath.WalkDir(filepath.Join(root, "internal"), func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		rel := relPath(path, root)
		if strings.HasPrefix(rel, "internal/kernel/rbac/") {
			return nil
		}
		f, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			return err
		}
		ast.Inspect(f, func(n ast.Node) bool {
			lit, ok := n.(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING {
				return true
			}
			v, err := strconv.Unquote(lit.Value)
			if err == nil && permissions[v] {
				t.Errorf("%s uses raw permission %q; use kernel/rbac constants", rel, v)
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatalf("scan internal: %v", err)
	}
}
