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

// commaSplitAllowlist lists files that split on "," for a protocol whose
// semantics are not a plain CSV list. Everything else uses text.SplitCSV so
// trimming and empty-part rules stay identical across surfaces.
var commaSplitAllowlist = map[string]string{
	"internal/kernel/text/text.go":            "canonical SplitCSV implementation",
	"internal/surface/httpx/client_ip.go":     "X-Forwarded-For is an ordered proxy chain; empty entries are skipped by IP parsing",
	"internal/surface/httpconsumer/routes.go": "If-None-Match is an ETag list with weak-comparison rules",
}

func TestCommaListsUseTextSplitCSV(t *testing.T) {
	root := repoRoot(t)
	for _, dir := range []string{"internal", "cmd"} {
		start := filepath.Join(root, dir)
		err := filepath.WalkDir(start, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() || !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
				return nil
			}
			f, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
			if err != nil {
				return err
			}
			file := relPath(path, root)
			ast.Inspect(f, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok || len(call.Args) != 2 {
					return true
				}
				sel, ok := call.Fun.(*ast.SelectorExpr)
				if !ok || sel.Sel.Name != "Split" {
					return true
				}
				pkg, ok := sel.X.(*ast.Ident)
				if !ok || pkg.Name != "strings" {
					return true
				}
				lit, ok := call.Args[1].(*ast.BasicLit)
				if !ok || lit.Kind != token.STRING {
					return true
				}
				if sep, err := strconv.Unquote(lit.Value); err == nil && sep == "," {
					if _, allowed := commaSplitAllowlist[file]; !allowed {
						t.Errorf("%s splits a comma list inline; use text.SplitCSV or add the file to commaSplitAllowlist with a justification", file)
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
