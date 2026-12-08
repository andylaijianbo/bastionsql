package governance

import (
	"slices"
	"strings"

	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/store"
)

func HasAnyRole(acc *store.AccountRecord, allowed ...string) bool {
	if acc == nil || !strings.EqualFold(acc.Status, "active") {
		return false
	}
	for _, r := range acc.Roles {
		if norm := strings.ToLower(strings.TrimSpace(r)); norm == rbac.RoleAdmin || norm == rbac.RolePlatformAdmin || slices.Contains(allowed, norm) {
			return true
		}
	}
	return false
}

func isActiveHuman(acc *store.AccountRecord) bool {
	return acc != nil && strings.EqualFold(acc.Status, "active") && strings.EqualFold(acc.Kind, "human")
}
func CanEditDraft(acc *store.AccountRecord) bool {
	return HasAnyRole(acc, rbac.RoleAuthor, rbac.RoleDeveloper, rbac.RoleAPIAdmin)
}
func CanPropose(acc *store.AccountRecord) bool { return CanEditDraft(acc) }
func CanActivateOrRollback(acc *store.AccountRecord) bool {
	return isActiveHuman(acc) && HasAnyRole(acc, rbac.RoleReviewer, rbac.RoleAPIAdmin)
}
func CanManageIAM(acc *store.AccountRecord) bool {
	return isActiveHuman(acc) && HasAnyRole(acc)
}
func CanRequestAccess(acc *store.AccountRecord) bool { return isActiveHuman(acc) }
func CanReviewAccessRequest(acc *store.AccountRecord) bool {
	return isActiveHuman(acc) && HasAnyRole(acc, rbac.RoleReviewer, rbac.RoleAPIAdmin)
}
func CanApprove(acc *store.AccountRecord, requiredRole string) bool {
	if !isActiveHuman(acc) {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(requiredRole)) {
	case "", rbac.RoleReviewer:
		return HasAnyRole(acc, rbac.RoleReviewer, rbac.RoleAPIAdmin)
	case rbac.RoleDeveloper:
		return HasAnyRole(acc, rbac.RoleDeveloper, rbac.RoleReviewer, rbac.RoleAPIAdmin)
	case rbac.RoleAPIAdmin:
		return HasAnyRole(acc, rbac.RoleAPIAdmin)
	case rbac.RolePlatformAdmin, rbac.RoleAdmin:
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
	{Key: rbac.PermAPIRead, Category: "Catalog & APIs", Label: "Read Catalog & Specs", Description: "View API catalog, active releases, OpenAPI 3.1 specs, and connection tests"},
	{Key: rbac.PermAPIEdit, Category: "API Studio", Label: "Edit Contracts & Debug Run", Description: "Acquire edit locks, modify SQL contracts and parameters, and run Debug Run"},
	{Key: rbac.PermAPIPropose, Category: "Governance", Label: "Propose Candidates", Description: "Submit draft API changes into the human review queue"},
	{Key: rbac.PermAPIApprove, Category: "Governance", Label: "Approve Candidates & Access", Description: "Approve or reject release candidates and consumer access requests (human SoD)"},
	{Key: rbac.PermAPIActivate, Category: "Releases", Label: "Activate & Rollback Releases", Description: "Promote approved candidates to active releases, rollback, or import snapshots"},
	{Key: rbac.PermAccessRequest, Category: "Catalog & APIs", Label: "Request Consumer Access", Description: "Submit access requests for consumer bindings from the Catalog or CLI"},
	{Key: rbac.PermDatasourceManage, Category: "Infrastructure", Label: "Manage Datasources", Description: "Register, update, and verify encrypted database connections"},
	{Key: rbac.PermConsumerManage, Category: "Consumers", Label: "Manage Consumers & Keys", Description: "Create consumers, issue and revoke API keys and bindings"},
	{Key: rbac.PermComponentManage, Category: "Components", Label: "Manage Reusable Components", Description: "Author and delete reusable parameter, masking, row-scope, and guardrail profiles"},
	{Key: rbac.PermIAMManage, Category: "IAM & Policy", Label: "Manage Users, Tokens & Roles", Description: "Create or disable accounts, manage author tokens, and configure RBAC roles"},
}

func PermissionCatalog() []PermissionSpec {
	out := make([]PermissionSpec, len(permissionCatalog))
	copy(out, permissionCatalog)
	return out
}

func BuiltinRoles() []store.RoleRecord {
	return []store.RoleRecord{
		{ID: rbac.RoleViewer, Name: "Viewer", Description: "Read-only catalog discovery and consumer access requester", Permissions: []string{rbac.PermAPIRead, rbac.PermAccessRequest}, CreatedBy: "system"},
		{ID: rbac.RoleAuthor, Name: "Author", Description: "SQL contract author and component maintainer", Permissions: []string{rbac.PermAPIRead, rbac.PermAPIEdit, rbac.PermAPIPropose, rbac.PermAccessRequest, rbac.PermComponentManage}, CreatedBy: "system"},
		{ID: rbac.RoleDeveloper, Name: "Developer Owner", Description: "Service owner with datasource, contract, and component authority", Permissions: []string{rbac.PermAPIRead, rbac.PermAPIEdit, rbac.PermAPIPropose, rbac.PermAccessRequest, rbac.PermDatasourceManage, rbac.PermComponentManage}, CreatedBy: "system"},
		{ID: rbac.RoleReviewer, Name: "Reviewer", Description: "Human governance reviewer for candidate approvals, rollbacks, and access requests", Permissions: []string{rbac.PermAPIRead, rbac.PermAPIApprove, rbac.PermAPIActivate, rbac.PermAccessRequest}, CreatedBy: "system"},
		{ID: rbac.RoleAPIAdmin, Name: "API Admin", Description: "Full API lifecycle, consumer credential, datasource, and component administrator", Permissions: []string{rbac.PermAPIRead, rbac.PermAPIEdit, rbac.PermAPIPropose, rbac.PermAPIApprove, rbac.PermAPIActivate, rbac.PermAccessRequest, rbac.PermDatasourceManage, rbac.PermConsumerManage, rbac.PermComponentManage}, CreatedBy: "system"},
		{ID: rbac.RolePlatformAdmin, Name: "Platform Admin", Description: "Unrestricted control plane, IAM, RBAC, and release governance administrator", Permissions: []string{rbac.PermAPIRead, rbac.PermAPIEdit, rbac.PermAPIPropose, rbac.PermAPIApprove, rbac.PermAPIActivate, rbac.PermAccessRequest, rbac.PermDatasourceManage, rbac.PermConsumerManage, rbac.PermComponentManage, rbac.PermIAMManage}, CreatedBy: "system"},
		{ID: rbac.RoleAdmin, Name: "Admin", Description: "Legacy alias for Platform Admin with full control-plane permissions", Permissions: []string{rbac.PermAPIRead, rbac.PermAPIEdit, rbac.PermAPIPropose, rbac.PermAPIApprove, rbac.PermAPIActivate, rbac.PermAccessRequest, rbac.PermDatasourceManage, rbac.PermConsumerManage, rbac.PermComponentManage, rbac.PermIAMManage}, CreatedBy: "system"},
	}
}
