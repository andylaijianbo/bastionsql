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
	isStoreName := func(name string) bool {
		return name == "st" || strings.Contains(strings.ToLower(name), "store")
	}
	isStoreValue := func(e ast.Expr) bool {
		switch v := e.(type) {
		case *ast.SelectorExpr:
			return isStoreName(v.Sel.Name)
		case *ast.Ident:
			return isStoreName(v.Name)
		}
		return false
	}
	// Asserting to a concrete pointer type (st.(*postgres.Store)) selects a
	// backend and is allowed; asserting to an interface, anonymous or named
	// (s.store.(batchStore)), is a capability probe.
	isInterfaceProbe := func(t ast.Expr) bool {
		switch t.(type) {
		case *ast.InterfaceType, *ast.Ident:
			return true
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
			if ta.Type != nil && isInterfaceProbe(ta.Type) {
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
