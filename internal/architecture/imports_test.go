package architecture

import (
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

const modulePath = "github.com/andylaijianbo/bastionsql/v2/"

// layerImports is the production dependency graph. Peer packages in the same
// layer may collaborate. Go rejects cycles between individual packages.
var layerImports = map[string][]string{
	"kernel":        {},
	"config":        {"kernel"},
	"observability": {"kernel"},
	"contract":      {"kernel"},
	"store":         {"kernel"},
	"governance":    {"contract", "kernel", "store"},
	"engine":        {"contract", "kernel", "observability", "store"},
	"demo":          {"contract", "governance", "kernel", "store"},
	"surface":       {"contract", "engine", "governance", "kernel", "observability", "store"},
	"app":           {"config", "contract", "engine", "governance", "kernel", "observability", "store", "surface"},
	"cli":           {"app", "config", "contract", "demo", "governance", "kernel", "store"},
}

// A few capabilities are narrower than a whole layer.
func forbiddenImport(from, to string) string {
	concreteStore := func(pkg string) bool {
		return under(pkg, "store/postgres") || under(pkg, "store/sqlite") || under(pkg, "store/sqlstore")
	}
	switch {
	case concreteStore(to) && from != "app" && !concreteStore(from):
		return "only app and metadata adapters may depend on concrete stores"
	case under(from, "surface") && (under(to, "engine/executor") || under(to, "engine/pythonsandbox")):
		return "surface requests must execute through ExecutionService"
	case under(to, "engine/datasource") && under(from, "surface") && !under(from, "surface/httpcontrol") && !under(from, "surface/mcpauthor"):
		return "only author endpoints may access datasource management and schema types"
	case under(to, "kernel/sqlast") && under(from, "surface"):
		return "SQL analysis belongs to engine and governance"
	case (under(from, "surface/httpconsumer") || under(from, "surface/mcpconsumer")) &&
		(under(to, "engine/guardrails") || under(to, "kernel/allowlist")):
		return "consumer access is enforced by ExecutionService"
	}
	return ""
}

func under(pkg, prefix string) bool {
	return pkg == prefix || strings.HasPrefix(pkg, prefix+"/")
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

func relPath(path, root string) string {
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return path
	}
	return filepath.ToSlash(rel)
}

// A cycle between layers can exist even when the individual packages compile.
func TestLayerGraphIsAcyclic(t *testing.T) {
	done := map[string]bool{}
	var visit func(string, []string)
	visit = func(layer string, path []string) {
		if done[layer] {
			return
		}
		deps, ok := layerImports[layer]
		if !ok {
			t.Fatalf("unknown layer %s via %v", layer, path)
		}
		if slices.Contains(path, layer) {
			t.Fatalf("layer cycle: %s", strings.Join(append(path, layer), " -> "))
		}
		for _, dep := range deps {
			visit(dep, append(path, layer))
		}
		done[layer] = true
	}
	for layer := range layerImports {
		visit(layer, nil)
	}
}

func TestImportBoundaries(t *testing.T) {
	root := repoRoot(t)
	err := filepath.WalkDir(filepath.Join(root, "internal"), func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		file := relPath(path, root)
		pkg := filepath.ToSlash(filepath.Dir(file))
		from := strings.TrimPrefix(pkg, "internal/")
		layer, _, _ := strings.Cut(from, "/")
		f, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		for _, spec := range f.Imports {
			p, err := strconv.Unquote(spec.Path.Value)
			if err != nil {
				return err
			}
			if p == "crypto/rand" && !cryptoRandAllowlist[pkg] {
				t.Errorf("%s imports crypto/rand directly; use internal/kernel/ids for identifiers or justify key material generation", file)
			}
			if !strings.HasPrefix(p, modulePath) {
				continue
			}
			to, internal := strings.CutPrefix(p, modulePath+"internal/")
			target, _, _ := strings.Cut(to, "/")
			allowed, known := layerImports[layer]
			if !internal || !known || (target != layer && !slices.Contains(allowed, target)) {
				t.Errorf("%s imports %s outside the %s layer; allowed layers: %v", file, p, layer, allowed)
			} else if reason := forbiddenImport(from, to); reason != "" {
				t.Errorf("%s imports %s: %s", file, to, reason)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
