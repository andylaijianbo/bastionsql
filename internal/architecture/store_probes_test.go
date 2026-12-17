package architecture

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strings"
	"testing"
)

// TestNoAnonymousInterfaceProbesOnStore rejects `x.store.(interface{ ... })`
// style probes. Every store capability is part of store.Store; a probe with a
// fallback branch is a second, untested code path.
func TestNoAnonymousInterfaceProbesOnStore(t *testing.T) {
	root := repoRoot(t)
	isStoreValue := func(e ast.Expr) bool {
		switch v := e.(type) {
		case *ast.SelectorExpr:
			return v.Sel.Name == "store" || v.Sel.Name == "Store"
		case *ast.Ident:
			return v.Name == "st" || v.Name == "store"
		}
		return false
	}
	err := filepath.WalkDir(filepath.Join(root, "internal"), func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		fset := token.NewFileSet()
		f, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			return err
		}
		ast.Inspect(f, func(n ast.Node) bool {
			ta, ok := n.(*ast.TypeAssertExpr)
			if !ok || !isStoreValue(ta.X) {
				return true
			}
			if _, anon := ta.Type.(*ast.InterfaceType); anon {
				t.Errorf("%s:%d probes the store for an ad-hoc interface; add the method to store.Store",
					relPath(path, root), fset.Position(ta.Pos()).Line)
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatalf("scan internal: %v", err)
	}
}
