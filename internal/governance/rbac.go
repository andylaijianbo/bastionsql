package governance

import (
	"slices"
	"strings"

	"github.com/bastionsql/bastionsql/internal/store"
)

// Canonical role names supported across BastionSQL v1.0 Control Plane & ADR-0031 policies.
const (
	RoleViewer        = "viewer"
	RoleAuthor        = "author"
	RoleDeveloper     = "developer-owner"
	RoleReviewer      = "reviewer"
	RoleAPIAdmin      = "api-admin"
	RolePlatformAdmin = "platform-admin"
	RoleAdmin         = "admin"
)

func HasAnyRole(acc *store.AccountRecord, allowed ...string) bool {
	if acc == nil || acc.Status == "disabled" || acc.Status == "revoked" {
		return false
	}
	for _, r := range acc.Roles {
		norm := strings.ToLower(strings.TrimSpace(r))
		if norm == RoleAdmin || norm == RolePlatformAdmin {
			return true
		}
		if slices.Contains(allowed, norm) {
			return true
		}
	}
	return false
}

func CanEditDraft(acc *store.AccountRecord) bool {
	return HasAnyRole(acc, RoleAuthor, RoleDeveloper, RoleAPIAdmin, RolePlatformAdmin, RoleAdmin)
}

func CanPropose(acc *store.AccountRecord) bool {
	return HasAnyRole(acc, RoleAuthor, RoleDeveloper, RoleAPIAdmin, RolePlatformAdmin, RoleAdmin)
}

func CanApprove(acc *store.AccountRecord, requiredRole string) bool {
	if acc == nil || strings.EqualFold(acc.Kind, "agent") || strings.EqualFold(acc.Kind, "consumer") {
		return false
	}
	if requiredRole == "" {
		return HasAnyRole(acc, RoleReviewer, RoleAPIAdmin, RolePlatformAdmin, RoleAdmin)
	}
	switch strings.ToLower(strings.TrimSpace(requiredRole)) {
	case RoleReviewer:
		return HasAnyRole(acc, RoleReviewer, RoleAPIAdmin, RolePlatformAdmin, RoleAdmin)
	case RoleAPIAdmin:
		return HasAnyRole(acc, RoleAPIAdmin, RolePlatformAdmin, RoleAdmin)
	case RolePlatformAdmin, RoleAdmin:
		return HasAnyRole(acc, RolePlatformAdmin, RoleAdmin)
	default:
		return HasAnyRole(acc, RoleReviewer, RoleAPIAdmin, RolePlatformAdmin, RoleAdmin)
	}
}

func CanActivateOrRollback(acc *store.AccountRecord) bool {
	if acc == nil || strings.EqualFold(acc.Kind, "agent") {
		return false
	}
	return HasAnyRole(acc, RoleReviewer, RoleAPIAdmin, RolePlatformAdmin, RoleAdmin)
}

func CanManageIAM(acc *store.AccountRecord) bool {
	if acc == nil || strings.EqualFold(acc.Kind, "agent") {
		return false
	}
	return HasAnyRole(acc, RoleAPIAdmin, RolePlatformAdmin, RoleAdmin)
}
