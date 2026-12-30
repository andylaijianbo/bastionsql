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

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// TestLifecycleStatesUseStoreConstants keeps persisted candidate, review and
// access-request states in internal/store/states.go. Governance decides
// transitions and sqlstore guards them in SQL; both must spell them the same.
func TestLifecycleStatesUseStoreConstants(t *testing.T) {
	root := repoRoot(t)
	const owner = "internal/store/states.go"
	states := []string{
		store.CandidateProposed, store.CandidateApproved, store.CandidateRejected, store.CandidateActivated,
		store.DecisionApproved, store.DecisionChangesRequested, store.AccessRequestPending,
	}
	err := filepath.WalkDir(filepath.Join(root, "internal"), func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		rel := relPath(path, root)
		if rel == owner {
			return nil
		}
		fset := token.NewFileSet()
		f, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			return err
		}
		ast.Inspect(f, func(n ast.Node) bool {
			lit, ok := n.(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING {
				return true
			}
			v, err := strconv.Unquote(lit.Value)
			if err != nil {
				return true
			}
			for _, s := range states {
				// Exact Go values, values quoted inside SQL text, or query
				// strings such as "?state=PENDING".
				if v == s || strings.Contains(v, "'"+s+"'") || strings.HasSuffix(v, "="+s) || strings.Contains(v, "="+s+"&") {
					t.Errorf("%s:%d spells lifecycle state %q; use the constants in %s", rel, fset.Position(lit.Pos()).Line, s, owner)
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
