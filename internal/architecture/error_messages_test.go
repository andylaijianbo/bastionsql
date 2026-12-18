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

const kernelErrorsImport = "github.com/bastionsql/bastionsql/internal/kernel/errors"

// errorMessageAllowlist lists structured-error call sites whose message
// intentionally carries detail derived from client input. Server-side failure
// text belongs in Cause (berr.Internal), never in Message; these exceptions
// are 4xx validation messages whose detail tells the caller what to fix, or
// sites owned by another change. Keys are "<repo-relative file>:<function>".
var errorMessageAllowlist = map[string]string{
	"internal/contract/compiler.go:CompileCapabilityIR":                "validateWorkflow returns author-facing validation messages",
	"internal/contract/openapi.go:ValidateOpenAPI31":                   "validates a client-supplied OpenAPI 3.1 document; parser detail tells the author what to fix",
	"internal/kernel/bundle/bundle.go:Import":                          "validates a client-supplied snapshot bundle; the decode error names the malformed release definition",
	"internal/engine/guardrails/cidr.go:ValidateCIDRs":                 "netip parse detail tells the author which CIDR/IP entry is malformed",
	"internal/engine/guardrails/keyset.go:ApplyKeysetPagination":       "SQL analysis rejection from sqlast.StripTrailingSemicolon explains the malformed statement",
	"internal/engine/guardrails/obo.go:ApplyOBORowScope":               "SQL analysis rejection from sqlast.StripTrailingSemicolon explains the malformed statement",
	"internal/engine/datasource/netpin.go:BuildTLSConfig":              "x509 parse detail tells the author which client cert/key PEM is malformed",
	"internal/engine/datasource/registry.go:prepareSQL":                "SQL analysis rejection from sqlast.StripTrailingSemicolon explains the malformed statement",
	"internal/engine/datasource/registry.go:buildMySQLDSN":             "mysql.ParseDSN detail tells the author which DSN field is malformed and does not echo the password",
	"internal/governance/draft_flow.go:propose":                        "reports malformed acceptanceCases JSON to the author with the JSON parse detail",
	"internal/governance/draft_flow.go:checkFrozenCandidate":           "reports malformed acceptanceCases JSON to the author with the JSON parse detail",
	"internal/engine/executor/sql_write.go:DefaultStoreTicketVerifier": "write ticket verifier is migrated by a separate change; remove this entry with it",
}

func isErrorIdentifier(name string) bool {
	return name == "err" || strings.HasSuffix(name, "Err")
}

// TestStructuredErrorsKeepUnderlyingErrorsOutOfMessages rejects berr.New and
// berr.Internal calls whose message expression embeds an error-valued
// identifier (err, tErr, ...). Driver, network, store and OS error text
// belongs in Cause via berr.Internal: clients get the fixed Message while the
// HTTP layer logs the cause for operators. Add a function to
// errorMessageAllowlist only when the detail is 4xx validation feedback that
// tells the caller what to fix.
func TestStructuredErrorsKeepUnderlyingErrorsOutOfMessages(t *testing.T) {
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
			fset := token.NewFileSet()
			f, err := parser.ParseFile(fset, path, nil, 0)
			if err != nil {
				return err
			}
			rel := relPath(path, root)
			errorImports := map[string]bool{}
			for _, spec := range f.Imports {
				p, err := strconv.Unquote(spec.Path.Value)
				if err != nil || p != kernelErrorsImport {
					continue
				}
				name := "errors"
				if spec.Name != nil {
					name = spec.Name.Name
				}
				errorImports[name] = true
			}
			if len(errorImports) == 0 {
				return nil
			}
			for _, decl := range f.Decls {
				fn, ok := decl.(*ast.FuncDecl)
				if !ok || fn.Body == nil {
					continue
				}
				if _, allowed := errorMessageAllowlist[rel+":"+fn.Name.Name]; allowed {
					continue
				}
				ast.Inspect(fn.Body, func(n ast.Node) bool {
					call, ok := n.(*ast.CallExpr)
					if !ok || len(call.Args) < 2 {
						return true
					}
					sel, ok := call.Fun.(*ast.SelectorExpr)
					if !ok || (sel.Sel.Name != "New" && sel.Sel.Name != "Internal") {
						return true
					}
					pkg, ok := sel.X.(*ast.Ident)
					if !ok || !errorImports[pkg.Name] {
						return true
					}
					if leak := firstErrorIdentifier(call.Args[1]); leak != "" {
						t.Errorf("%s:%d berr.%s message embeds error identifier %q; use berr.Internal with a fixed message and attach the error as cause (or allowlist the site with a justification)",
							rel, fset.Position(call.Pos()).Line, sel.Sel.Name, leak)
					}
					return true
				})
			}
			return nil
		})
		if err != nil {
			t.Fatalf("scan %s: %v", dir, err)
		}
	}
}

func firstErrorIdentifier(expr ast.Expr) string {
	var found string
	ast.Inspect(expr, func(n ast.Node) bool {
		if found != "" {
			return false
		}
		if id, ok := n.(*ast.Ident); ok && isErrorIdentifier(id.Name) {
			found = id.Name
		}
		return true
	})
	return found
}
