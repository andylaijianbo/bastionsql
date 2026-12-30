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

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// TestTokenPrefixesUseAuthnConstants keeps credential and ticket prefixes in
// kernel/authn and store. Minting and classification go through
// authn.NewAuthorToken / NewConsumerToken / IsAuthorToken / IsConsumerToken,
// so the prefix, display length and hash cannot drift between surfaces.
func TestTokenPrefixesUseAuthnConstants(t *testing.T) {
	root := repoRoot(t)
	owners := map[string]bool{"internal/kernel/authn/tokens.go": true, "internal/store/defaults.go": true}
	prefixes := []string{
		authn.AuthorTokenPrefix,
		authn.ConsumerTokenPrefix,
		authn.OAuthTokenPrefix,
		authn.OAuthRefreshTokenPrefix,
		authn.OAuthClientIDPrefix,
		authn.OAuthClientSecretPrefix,
		store.WriteTicketIDPrefix,
	}
	err := filepath.WalkDir(filepath.Join(root, "internal"), func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		rel := relPath(path, root)
		if owners[rel] {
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
			for _, p := range prefixes {
				// Fixed demo tokens (full values) are allowed; a bare prefix is not.
				if v == p {
					t.Errorf("%s:%d spells the %q prefix; use kernel/authn or store constants", rel, fset.Position(lit.Pos()).Line, p)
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
