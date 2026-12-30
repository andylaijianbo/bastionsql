package governance

import (
	"slices"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
)

// TestPermissionCatalogMatchesVocabulary keeps the user-facing permission
// catalog and the canonical rbac constants from drifting apart.
func TestPermissionCatalogMatchesVocabulary(t *testing.T) {
	catalog := make([]string, 0)
	for _, spec := range PermissionCatalog() {
		catalog = append(catalog, spec.Key)
	}
	for _, key := range rbac.PermissionKeys() {
		if !slices.Contains(catalog, key) {
			t.Errorf("rbac permission %q is missing from PermissionCatalog", key)
		}
	}
	for _, key := range catalog {
		if !slices.Contains(rbac.PermissionKeys(), key) {
			t.Errorf("catalog permission %q is not defined in kernel/rbac", key)
		}
	}
}
