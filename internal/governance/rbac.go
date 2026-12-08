package governance

import (
	"slices"
	"strings"

	"github.com/bastionsql/bastionsql/internal/store"
)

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
	if acc == nil || !strings.EqualFold(acc.Status, "active") {
		return false
	}
	for _, r := range acc.Roles {
		if norm := strings.ToLower(strings.TrimSpace(r)); norm == RoleAdmin || norm == RolePlatformAdmin || slices.Contains(allowed, norm) {
			return true
		}
	}
	return false
}

func isActiveHuman(acc *store.AccountRecord) bool {
	return acc != nil && strings.EqualFold(acc.Status, "active") && strings.EqualFold(acc.Kind, "human")
}
func CanEditDraft(acc *store.AccountRecord) bool { return HasAnyRole(acc, RoleAuthor, RoleDeveloper, RoleAPIAdmin) }
func CanPropose(acc *store.AccountRecord) bool   { return CanEditDraft(acc) }
func CanActivateOrRollback(acc *store.AccountRecord) bool {
	return isActiveHuman(acc) && HasAnyRole(acc, RoleReviewer, RoleAPIAdmin)
}
func CanManageIAM(acc *store.AccountRecord) bool {
	return isActiveHuman(acc) && HasAnyRole(acc)
}
func CanRequestAccess(acc *store.AccountRecord) bool { return isActiveHuman(acc) }
func CanReviewAccessRequest(acc *store.AccountRecord) bool {
	return isActiveHuman(acc) && HasAnyRole(acc, RoleReviewer, RoleAPIAdmin)
}
func CanApprove(acc *store.AccountRecord, requiredRole string) bool {
	if !isActiveHuman(acc) {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(requiredRole)) {
	case "", RoleReviewer:
		return HasAnyRole(acc, RoleReviewer, RoleAPIAdmin)
	case RoleDeveloper:
		return HasAnyRole(acc, RoleDeveloper, RoleReviewer, RoleAPIAdmin)
	case RoleAPIAdmin:
		return HasAnyRole(acc, RoleAPIAdmin)
	case RolePlatformAdmin, RoleAdmin:
		return HasAnyRole(acc)
	default:
		return false
	}
}

func CanManageComponents(acc *store.AccountRecord) bool {
	return isActiveHuman(acc) && (CanEditDraft(acc) || CanManageIAM(acc))
}

type PermissionSpec struct {
	Key         string `json:"key"`
	Category    string `json:"category"`
	Label       string `json:"label"`
	Description string `json:"description"`
}

var permissionCatalog = []PermissionSpec{
	{Key: "api:read", Category: "Catalog & APIs", Label: "Read Catalog & Specs", Description: "View API catalog, active releases, OpenAPI 3.1 specs, and connection tests"},
	{Key: "api:edit", Category: "API Studio", Label: "Edit Contracts & Debug Run", Description: "Acquire edit locks, modify SQL contracts and parameters, and run Debug Run"},
	{Key: "api:propose", Category: "Governance", Label: "Propose Candidates", Description: "Submit draft API changes into the human review queue"},
	{Key: "api:approve", Category: "Governance", Label: "Approve Candidates & Access", Description: "Approve or reject release candidates and consumer access requests (human SoD)"},
	{Key: "api:activate", Category: "Releases", Label: "Activate & Rollback Releases", Description: "Promote approved candidates to active releases, rollback, or import snapshots"},
	{Key: "access:request", Category: "Catalog & APIs", Label: "Request Consumer Access", Description: "Submit access requests for consumer bindings from the Catalog or CLI"},
	{Key: "datasource:manage", Category: "Infrastructure", Label: "Manage Datasources", Description: "Register, update, and verify encrypted database connections"},
	{Key: "consumer:manage", Category: "Consumers", Label: "Manage Consumers & Keys", Description: "Create consumers, issue and revoke API keys and bindings"},
	{Key: "component:manage", Category: "Components", Label: "Manage Reusable Components", Description: "Author and delete reusable parameter, masking, row-scope, and guardrail profiles"},
	{Key: "iam:manage", Category: "IAM & Policy", Label: "Manage Users, Tokens & Roles", Description: "Create or disable accounts, manage author tokens, and configure RBAC roles"},
}

func PermissionCatalog() []PermissionSpec {
	out := make([]PermissionSpec, len(permissionCatalog))
	copy(out, permissionCatalog)
	return out
}

func BuiltinRoles() []store.RoleRecord {
	return []store.RoleRecord{
		{ID: RoleViewer, Name: "Viewer", Description: "Read-only catalog discovery and consumer access requester", Permissions: []string{"api:read", "access:request"}, CreatedBy: "system"},
		{ID: RoleAuthor, Name: "Author", Description: "SQL contract author and component maintainer", Permissions: []string{"api:read", "api:edit", "api:propose", "access:request", "component:manage"}, CreatedBy: "system"},
		{ID: RoleDeveloper, Name: "Developer Owner", Description: "Service owner with datasource, contract, and component authority", Permissions: []string{"api:read", "api:edit", "api:propose", "access:request", "datasource:manage", "component:manage"}, CreatedBy: "system"},
		{ID: RoleReviewer, Name: "Reviewer", Description: "Human governance reviewer for candidate approvals, rollbacks, and access requests", Permissions: []string{"api:read", "api:approve", "api:activate", "access:request"}, CreatedBy: "system"},
		{ID: RoleAPIAdmin, Name: "API Admin", Description: "Full API lifecycle, consumer credential, datasource, and component administrator", Permissions: []string{"api:read", "api:edit", "api:propose", "api:approve", "api:activate", "access:request", "datasource:manage", "consumer:manage", "component:manage"}, CreatedBy: "system"},
		{ID: RolePlatformAdmin, Name: "Platform Admin", Description: "Unrestricted control plane, IAM, RBAC, and release governance administrator", Permissions: []string{"api:read", "api:edit", "api:propose", "api:approve", "api:activate", "access:request", "datasource:manage", "consumer:manage", "component:manage", "iam:manage"}, CreatedBy: "system"},
		{ID: RoleAdmin, Name: "Admin", Description: "Legacy alias for Platform Admin with full control-plane permissions", Permissions: []string{"api:read", "api:edit", "api:propose", "api:approve", "api:activate", "access:request", "datasource:manage", "consumer:manage", "component:manage", "iam:manage"}, CreatedBy: "system"},
	}
}
