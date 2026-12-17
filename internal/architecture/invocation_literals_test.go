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

	"github.com/bastionsql/bastionsql/internal/store"
)

// TestInvocationVocabularyUsesStoreConstants keeps persisted invocation
// channels and synthetic authoring identities in internal/store/invocation.go.
// Writers (engine, app) and readers (sqlstore filters, governance smoke
// checks) previously spelled them independently and drifted apart. Generic
// channel names such as "http" are not checked; they also mean URL schemes.
func TestInvocationVocabularyUsesStoreConstants(t *testing.T) {
	root := repoRoot(t)
	const owner = "internal/store/invocation.go"
	tokens := []string{
		store.ChannelWorkflowStep, store.ChannelAcceptanceStep, store.ChannelWorkflowDebug,
		store.SmokeChannelPrefix, store.AcceptanceRunnerConsumerID, store.AcceptanceBindingID,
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
			for _, tok := range tokens {
				// Exact Go values, or values quoted inside SQL text.
				if v == tok || strings.Contains(v, "'"+tok) {
					t.Errorf("%s:%d spells invocation vocabulary %q; use the constants in %s",
						rel, fset.Position(lit.Pos()).Line, tok, owner)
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
