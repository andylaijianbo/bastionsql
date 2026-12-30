package architecture

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
)

// webConstList reads `export const <name> = [...] as const` from the web
// client, the single web-side declaration of a server-owned vocabulary.
func webConstList(t *testing.T, name string) []string {
	t.Helper()
	src, err := os.ReadFile(filepath.Join(repoRoot(t), "web", "src", "api", "client.ts"))
	if err != nil {
		t.Fatalf("read web/src/api/client.ts: %v", err)
	}
	m := regexp.MustCompile(`export const ` + name + ` = \[([^\]]*)\] as const`).FindSubmatch(src)
	if m == nil {
		t.Fatalf("web/src/api/client.ts must declare `export const %s = [...] as const`", name)
	}
	var out []string
	for _, item := range strings.Split(string(m[1]), ",") {
		if item = strings.Trim(strings.TrimSpace(item), `"'`); item != "" {
			out = append(out, item)
		}
	}
	return out
}

// TestWebEnvironmentsMatchKernel keeps the web client's environment list equal
// to internal/kernel/environment, so the UI never offers or rejects an
// environment the server treats differently.
func TestWebEnvironmentsMatchKernel(t *testing.T) {
	if web := webConstList(t, "releaseEnvironments"); !slices.Equal(web, environment.All()) {
		t.Fatalf("web releaseEnvironments = %v, kernel/environment.All() = %v", web, environment.All())
	}
}

// TestWebGrantExpiryWindowMatchesGovernance keeps the "expiring" badge in My
// Apps on the same window as the server's expiry flag and notices.
func TestWebGrantExpiryWindowMatchesGovernance(t *testing.T) {
	src, err := os.ReadFile(filepath.Join(repoRoot(t), "web", "src", "api", "client.ts"))
	if err != nil {
		t.Fatalf("read web/src/api/client.ts: %v", err)
	}
	m := regexp.MustCompile(`export const grantExpiryNoticeDays = (\d+);`).FindSubmatch(src)
	if m == nil {
		t.Fatal("web/src/api/client.ts must declare `export const grantExpiryNoticeDays = <days>;`")
	}
	if got, _ := strconv.Atoi(string(m[1])); got != governance.GrantExpiryNoticeDays {
		t.Fatalf("web grantExpiryNoticeDays = %d, governance.GrantExpiryNoticeDays = %d", got, governance.GrantExpiryNoticeDays)
	}
}

// TestWebAPIKindsMatchContract keeps the web client's API kind list equal to
// the contract's capability kinds.
func TestWebAPIKindsMatchContract(t *testing.T) {
	// Collect every CapabilityKind constant, so adding a kind without
	// mirroring it in the web client fails here.
	pkgs, err := parser.ParseDir(token.NewFileSet(), filepath.Join(repoRoot(t), "internal", "contract"),
		func(fi fs.FileInfo) bool { return !strings.HasSuffix(fi.Name(), "_test.go") }, 0)
	if err != nil {
		t.Fatalf("parse internal/contract: %v", err)
	}
	var want []string
	for _, pkg := range pkgs {
		for _, file := range pkg.Files {
			ast.Inspect(file, func(n ast.Node) bool {
				spec, ok := n.(*ast.ValueSpec)
				if !ok {
					return true
				}
				if id, ok := spec.Type.(*ast.Ident); !ok || id.Name != "CapabilityKind" {
					return true
				}
				for _, v := range spec.Values {
					if lit, ok := v.(*ast.BasicLit); ok && lit.Kind == token.STRING {
						s, _ := strconv.Unquote(lit.Value)
						want = append(want, s)
					}
				}
				return true
			})
		}
	}
	if !slices.Contains(want, string(contract.KindSQLRead)) {
		t.Fatalf("found no CapabilityKind constants in internal/contract: %v", want)
	}
	web := webConstList(t, "apiKinds")
	slices.Sort(web)
	slices.Sort(want)
	if !slices.Equal(web, want) {
		t.Fatalf("web apiKinds = %v, contract kinds = %v", web, want)
	}
}

func TestWebComponentKindsMatchContract(t *testing.T) {
	if web := webConstList(t, "componentKinds"); !slices.Equal(web, contract.ComponentKinds()) {
		t.Fatalf("web componentKinds = %v, contract.ComponentKinds() = %v", web, contract.ComponentKinds())
	}
}

func TestWebDatasourceDialectsMatchContract(t *testing.T) {
	if web := webConstList(t, "datasourceDialects"); !slices.Equal(web, contract.DatasourceDialects()) {
		t.Fatalf("web datasourceDialects = %v, contract.DatasourceDialects() = %v", web, contract.DatasourceDialects())
	}
}

func TestWebQueryFilterOperatorsMatchContract(t *testing.T) {
	if web := webConstList(t, "queryFilterOperators"); !slices.Equal(web, contract.QueryFilterOperators()) {
		t.Fatalf("web queryFilterOperators = %v, contract.QueryFilterOperators() = %v", web, contract.QueryFilterOperators())
	}
}
