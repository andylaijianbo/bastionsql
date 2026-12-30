package architecture

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// TestInvocationVocabularyUsesStoreConstants keeps persisted invocation
// channels and synthetic authoring identities in internal/store/invocation.go.
// Writers (engine, app) and readers (sqlstore filters, governance smoke
// checks) previously spelled them independently and drifted apart. Generic
// channel names such as "http" are not checked; they also mean URL schemes.
func TestInvocationVocabularyUsesStoreConstants(t *testing.T) {
	root := repoRoot(t)
	const owner = "internal/store/invocation.go"
	outcomes := map[string]bool{store.OutcomeAllow: true, store.OutcomeDenied: true, store.OutcomeError: true, "deny": true}
	// outcome='allow' or outcome IN ('denied', ...) written out in SQL text,
	// as opposed to a quote followed by a concatenated store constant.
	sqlOutcomeLiteral := regexp.MustCompile(`(?i)outcome\s*(=|in\s*\()\s*'[a-z]`)
	tokens := []string{
		store.ChannelWorkflowStep, store.ChannelAcceptanceStep, store.ChannelWorkflowDebug,
		store.AcceptanceRunnerConsumerID, store.AcceptanceBindingID,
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
		report := func(pos token.Pos, what string) {
			t.Errorf("%s:%d spells invocation %s; use the constants in %s", rel, fset.Position(pos).Line, what, owner)
		}
		isOutcome := func(e ast.Expr) bool {
			if sel, ok := e.(*ast.SelectorExpr); ok {
				return sel.Sel.Name == "Outcome"
			}
			id, ok := e.(*ast.Ident)
			return ok && id.Name == "Outcome"
		}
		// Only invocation outcome values: policy rules also have an Outcome field.
		isString := func(e ast.Expr) bool {
			lit, ok := e.(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING {
				return false
			}
			v, _ := strconv.Unquote(lit.Value)
			return outcomes[strings.ToLower(v)]
		}
		ast.Inspect(f, func(n ast.Node) bool {
			switch node := n.(type) {
			case *ast.BinaryExpr: // rec.Outcome == "allow"
				if (isOutcome(node.X) && isString(node.Y)) || (isOutcome(node.Y) && isString(node.X)) {
					report(node.Pos(), "outcome")
				}
			case *ast.KeyValueExpr: // InvocationRecord{Outcome: "allow"}
				if isOutcome(node.Key) && isString(node.Value) {
					report(node.Pos(), "outcome")
				}
			case *ast.BasicLit:
				if node.Kind != token.STRING {
					return true
				}
				v, err := strconv.Unquote(node.Value)
				if err != nil {
					return true
				}
				if strings.HasPrefix(v, store.SmokeChannelPrefix) || strings.Contains(v, "'"+store.SmokeChannelPrefix) {
					report(node.Pos(), "smoke channel")
				}
				if sqlOutcomeLiteral.MatchString(v) {
					report(node.Pos(), "outcome in SQL")
				}
				for _, tok := range tokens {
					// Exact Go values, or values quoted inside SQL text.
					if v == tok || strings.Contains(v, "'"+tok) {
						report(node.Pos(), "vocabulary "+strconv.Quote(tok))
					}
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
