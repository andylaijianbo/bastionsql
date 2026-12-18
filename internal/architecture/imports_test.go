package architecture

import (
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

const modulePath = "github.com/bastionsql/bastionsql/"

// importRule forbids packages under From from importing any ModulePrefix.
// The module prefix is relative to the repository, e.g. "internal/surface".
type importRule struct {
	From         string
	ModulePrefix []string
	Why          string
}

var importRules = []importRule{
	{
		From:         "internal/cli",
		ModulePrefix: []string{"internal/store/sqlite", "internal/store/postgres", "internal/store/sqlstore"},
		Why:          "open the configured metadata store through app",
	},
	{
		From:         "internal/engine",
		ModulePrefix: []string{"internal/surface"},
		Why:          "execution receives client identity and IP independently of transport",
	},
	{
		From:         "internal/surface/httpconsumer",
		ModulePrefix: []string{"internal/engine/guardrails", "internal/kernel/allowlist"},
		Why:          "consumer access is enforced by ExecutionService",
	},
	{
		From:         "internal/surface/mcpconsumer",
		ModulePrefix: []string{"internal/engine/guardrails", "internal/kernel/allowlist"},
		Why:          "consumer access is enforced by ExecutionService",
	},
	{
		From:         "internal/demo",
		ModulePrefix: []string{"internal/surface"},
		Why:          "demo seeds kernel state; it must not depend on an HTTP/MCP surface",
	},
	{
		From:         "internal/store/idempotency",
		ModulePrefix: []string{"internal/store/sqlstore", "internal/store/sqlite", "internal/store/postgres"},
		Why:          "idempotency is storage-neutral; use internal/store/sqldialect and internal/store",
	},
	{
		From:         "internal/surface/ops",
		ModulePrefix: []string{"internal/store/sqlstore", "internal/store/sqlite", "internal/store/postgres"},
		Why:          "ops reports state through internal/store contracts, not a concrete store",
	},
	{
		From:         "internal/kernel",
		ModulePrefix: []string{"internal/surface", "internal/store", "internal/contract", "internal/governance", "internal/engine", "internal/app", "internal/cli"},
		Why:          "kernel is the innermost layer and must remain independent of storage, contracts and application layers",
	},
	{
		From:         "internal/store",
		ModulePrefix: []string{"internal/surface", "internal/engine", "internal/governance"},
		Why:          "store is a low-level contract; upper layers depend on it, not the reverse",
	},
	{
		From:         "internal/surface",
		ModulePrefix: []string{"internal/kernel/sqlast"},
		Why:          "SQL analysis belongs to engine and governance, which share the app's warmed analyzer",
	},
}

// cryptoRandAllowlist lists packages allowed to call crypto/rand directly.
// Identifier generation belongs to internal/kernel/ids; the remaining entries
// generate key material or salts, not identifiers.
var cryptoRandAllowlist = map[string]bool{
	"internal/kernel/ids":   true,
	"internal/kernel/authn": true,
	"internal/store/crypto": true,
	"internal/config":       true,
}

func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("Getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("go.mod not found above %s", dir)
		}
		dir = parent
	}
}

// importsUnder returns the internal imports of non-test files under rel,
// keyed by repository-relative file path.
func importsUnder(t *testing.T, root, rel string) map[string][]string {
	t.Helper()
	out := map[string][]string{}
	start := filepath.Join(root, filepath.FromSlash(rel))
	err := filepath.WalkDir(start, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		f, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		for _, spec := range f.Imports {
			p, err := strconv.Unquote(spec.Path.Value)
			if err != nil || !strings.HasPrefix(p, modulePath) {
				continue
			}
			file := relPath(path, root)
			out[file] = append(out[file], strings.TrimPrefix(p, modulePath))
		}
		return nil
	})
	if err != nil {
		t.Fatalf("scan %s: %v", rel, err)
	}
	return out
}

func relPath(path, root string) string {
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return path
	}
	return filepath.ToSlash(rel)
}

func TestImportBoundaries(t *testing.T) {
	root := repoRoot(t)
	for _, rule := range importRules {
		for file, imports := range importsUnder(t, root, rule.From) {
			for _, imported := range imports {
				for _, forbidden := range rule.ModulePrefix {
					if imported == forbidden || strings.HasPrefix(imported, forbidden+"/") {
						t.Errorf("%s imports %s: %s", file, imported, rule.Why)
					}
				}
			}
		}
	}
}

func TestCryptoRandOnlyInApprovedPackages(t *testing.T) {
	root := repoRoot(t)
	internalRoot := filepath.Join(root, "internal")
	err := filepath.WalkDir(internalRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		f, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		pkg := filepath.ToSlash(filepath.Dir(relPath(path, root)))
		for _, spec := range f.Imports {
			p, err := strconv.Unquote(spec.Path.Value)
			if err == nil && p == "crypto/rand" && !cryptoRandAllowlist[pkg] {
				t.Errorf("%s imports crypto/rand directly; use internal/kernel/ids for identifiers or add the package to the allowlist with a justification", relPath(path, root))
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("scan internal: %v", err)
	}
}
