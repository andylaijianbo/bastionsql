// Package rbac defines the role and permission vocabulary shared by the
// governance policy, Control Plane, MCP surfaces, bundle validation, demo
// seeding and CLI defaults. It contains identifiers only; enforcement lives
// in internal/governance.
package rbac

import "slices"

const (
	RoleViewer        = "viewer"
	RoleAuthor        = "author"
	RoleDeveloper     = "developer-owner"
	RoleReviewer      = "reviewer"
	RoleAPIAdmin      = "api-admin"
	RolePlatformAdmin = "platform-admin"
	RoleAdmin         = "admin"
)

// approvalRank orders the roles that can be required to approve a change.
// admin is the legacy alias of platform-admin and ranks with it.
var approvalRank = map[string]int{RoleDeveloper: 1, RoleReviewer: 2, RoleAPIAdmin: 3, RolePlatformAdmin: 4, RoleAdmin: 4}

// ApprovalRank returns how senior a required approver role is, or 0 when the
// role cannot be required for approval (viewer, author, custom roles).
func ApprovalRank(role string) int { return approvalRank[role] }

const (
	PermAPIRead          = "api:read"
	PermAPIEdit          = "api:edit"
	PermAPIPropose       = "api:propose"
	PermAPIApprove       = "api:approve"
	PermAPIActivate      = "api:activate"
	PermAccessRequest    = "access:request"
	PermDatasourceManage = "datasource:manage"
	PermConsumerManage   = "consumer:manage"
	PermComponentManage  = "component:manage"
	PermIAMManage        = "iam:manage"
)

var permissionKeys = []string{
	PermAPIRead,
	PermAPIEdit,
	PermAPIPropose,
	PermAPIApprove,
	PermAPIActivate,
	PermAccessRequest,
	PermDatasourceManage,
	PermConsumerManage,
	PermComponentManage,
	PermIAMManage,
}

// PermissionKeys returns the canonical set of permission identifiers.
func PermissionKeys() []string {
	return slices.Clone(permissionKeys)
}

func IsPermission(key string) bool { return slices.Contains(permissionKeys, key) }
