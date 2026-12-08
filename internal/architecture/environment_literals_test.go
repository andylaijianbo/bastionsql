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
)

// environmentLiteralsAllowlist lists files allowed to assign an environment
// literal to a variable. Environment parsing and defaults live only in
// internal/kernel/environment (ADR-0030).
var environmentLiteralsAllowlist = map[string]string{
	"internal/kernel/environment/environment.go": "canonical environment constants",
}

// TestEnvironmentLiteralsUseKernelPackage rejects ad-hoc `env = "prod"` style
// defaults and validation. They drift in casing, whitespace and empty-value
// handling; kernel/environment.Normalize/Default/Valid are the single source.
func TestEnvironmentLiteralsUseKernelPackage(t *testing.T) {
	root := repoRoot(t)
	isEnvName := func(name string) bool {
		return strings.Contains(strings.ToLower(name), "env")
	}
	envLiteral := func(expr ast.Expr) bool {
		lit, ok := expr.(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			return false
		}
		value, err := strconv.Unquote(lit.Value)
		if err != nil {
			return false
		}
		switch value {
		case "dev", "test", "prod":
			return true
		default:
			return false
		}
	}
	report := func(file string, pos token.Pos, fset *token.FileSet) {
		if _, allowed := environmentLiteralsAllowlist[file]; allowed {
			return
		}
		t.Errorf("%s:%d assigns an environment literal; use kernel/environment helpers or add the file to the allowlist with a justification",
			file, fset.Position(pos).Line)
	}

	for _, dir := range []string{"internal", "cmd"} {
		start := filepath.Join(root, dir)
		err := filepath.WalkDir(start, func(path string, d fs.DirEntry, err error) error {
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
			file := relPath(path, root)
			ast.Inspect(f, func(n ast.Node) bool {
				switch node := n.(type) {
				case *ast.AssignStmt:
					for i, lhs := range node.Lhs {
						id, ok := lhs.(*ast.Ident)
						if !ok || !isEnvName(id.Name) || i >= len(node.Rhs) {
							continue
						}
						if envLiteral(node.Rhs[i]) {
							report(file, node.Pos(), fset)
						}
					}
				case *ast.ValueSpec:
					for i, name := range node.Names {
						if !isEnvName(name.Name) || i >= len(node.Values) {
							continue
						}
						if envLiteral(node.Values[i]) {
							report(file, node.Pos(), fset)
						}
					}
				}
				return true
			})
			return nil
		})
		if err != nil {
			t.Fatalf("scan %s: %v", dir, err)
		}
	}
}
