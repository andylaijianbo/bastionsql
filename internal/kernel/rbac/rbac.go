// Package rbac defines the role and permission vocabulary shared by the
// governance policy, Control Plane, MCP surfaces, bundle validation, demo
// seeding and CLI defaults. It contains identifiers only; enforcement lives
// in internal/governance.
package rbac

const (
	RoleViewer        = "viewer"
	RoleAuthor        = "author"
	RoleDeveloper     = "developer-owner"
	RoleReviewer      = "reviewer"
	RoleAPIAdmin      = "api-admin"
	RolePlatformAdmin = "platform-admin"
	RoleAdmin         = "admin"
)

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
	out := make([]string, len(permissionKeys))
	copy(out, permissionKeys)
	return out
}
