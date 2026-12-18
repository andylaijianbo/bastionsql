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

// TestAuditWriteErrorsAreNotDiscarded rejects `_, _ = x.AppendAudit(...)` and
// bare `x.AppendAudit(...)` statements in production code. A best-effort
// audit write goes through audit.Record, which logs failures; anything else
// must handle the returned error.
func TestAuditWriteErrorsAreNotDiscarded(t *testing.T) {
	root := repoRoot(t)
	isAppend := func(e ast.Expr) bool {
		call, ok := e.(*ast.CallExpr)
		if !ok {
			return false
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		return ok && sel.Sel.Name == "AppendAudit"
	}
	allBlank := func(lhs []ast.Expr) bool {
		for _, e := range lhs {
			if id, ok := e.(*ast.Ident); !ok || id.Name != "_" {
				return false
			}
		}
		return true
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
		rel := relPath(path, root)
		ast.Inspect(f, func(n ast.Node) bool {
			switch s := n.(type) {
			case *ast.ExprStmt:
				if isAppend(s.X) {
					t.Errorf("%s:%d ignores the AppendAudit error; use audit.Record or handle it", rel, fset.Position(s.Pos()).Line)
				}
			case *ast.GoStmt:
				if isAppend(s.Call) {
					t.Errorf("%s:%d ignores the AppendAudit error in a go statement; use audit.Record", rel, fset.Position(s.Pos()).Line)
				}
			case *ast.DeferStmt:
				if isAppend(s.Call) {
					t.Errorf("%s:%d ignores the AppendAudit error in a defer; use audit.Record", rel, fset.Position(s.Pos()).Line)
				}
			case *ast.AssignStmt:
				// The error is the last result; discarding it is enough to be wrong.
				if len(s.Rhs) == 1 && isAppend(s.Rhs[0]) && len(s.Lhs) == 2 && allBlank(s.Lhs[1:]) {
					t.Errorf("%s:%d discards the AppendAudit error; use audit.Record or handle it", rel, fset.Position(s.Pos()).Line)
				}
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatalf("scan internal: %v", err)
	}
}
