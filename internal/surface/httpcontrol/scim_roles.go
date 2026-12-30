package httpcontrol

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
)

// scimRoleEvalCtx caches valid roles, group-to-role config, and batch-loaded
// accounts across a break-glass check and subsequent role recomputation.
type scimRoleEvalCtx struct {
	validRoles map[string]bool
	groupRoles map[string]string
	accounts   map[string]store.AccountRecord
}

func isPlatformAdminRole(role string) bool {
	norm := strings.ToLower(strings.TrimSpace(role))
	return norm == rbac.RolePlatformAdmin || norm == rbac.RoleAdmin
}

func hasPlatformAdminRole(roles []string) bool {
	for _, role := range roles {
		if isPlatformAdminRole(role) {
			return true
		}
	}
	return false
}

func (h *Handler) validRoleSet(ctx context.Context) (map[string]bool, error) {
	valid := make(map[string]bool)
	for _, br := range governance.BuiltinRoles() {
		valid[br.ID] = true
	}
	custom, err := h.store.ListRoles(ctx)
	if err != nil {
		return nil, err
	}
	for _, cr := range custom {
		valid[cr.ID] = true
	}
	return valid, nil
}

func mapSCIMGroupRoles(groups []store.SCIMGroupRecord, mapping map[string]string, validRoles map[string]bool) []string {
	lowerMap := make(map[string]string, len(mapping))
	for k, v := range mapping {
		lowerMap[strings.ToLower(strings.TrimSpace(k))] = strings.TrimSpace(v)
	}
	seen := make(map[string]bool)
	roles := make([]string, 0, len(groups))
	add := func(role string) {
		role = strings.TrimSpace(role)
		if role == "" || !validRoles[role] || seen[role] {
			return
		}
		seen[role] = true
		roles = append(roles, role)
	}
	for _, g := range groups {
		if r := strings.TrimSpace(mapping[g.DisplayName]); r != "" {
			add(r)
			continue
		}
		if r := lowerMap[strings.ToLower(strings.TrimSpace(g.DisplayName))]; r != "" {
			add(r)
			continue
		}
		if g.ExternalID != "" {
			if r := strings.TrimSpace(mapping[g.ExternalID]); r != "" {
				add(r)
				continue
			}
			if r := lowerMap[strings.ToLower(strings.TrimSpace(g.ExternalID))]; r != "" {
				add(r)
				continue
			}
		}
	}
	if len(roles) == 0 {
		return []string{rbac.RoleViewer}
	}
	sort.Strings(roles)
	return roles
}

func (h *Handler) checkBreakGlassAccount(ctx context.Context, w http.ResponseWriter, acc *store.AccountRecord, action string) bool {
	if acc == nil || !acc.IsActive() || !hasPlatformAdminRole(acc.Roles) {
		return true
	}
	count, err := h.store.CountActivePlatformAdmins(ctx)
	if err != nil {
		writeSCIMInternalError(w, "count active platform admins", err)
		return false
	}
	if count <= 1 {
		audit.Record(ctx, h.store, audit.Event{
			ActorID:      scimActorID,
			Action:       "scim.break_glass_blocked",
			ResourceType: "account",
			ResourceID:   acc.ID,
			Summary:      fmt.Sprintf("Blocked SCIM %s on last active platform-admin %s", action, acc.ID),
		})
		writeSCIMError(w, http.StatusBadRequest, "mutability", "Cannot "+action+" the last active platform administrator")
		return false
	}
	return true
}

// checkBreakGlassGroupChange verifies that applying projected group state (where
// projectedGroup is nil on delete) will not leave zero active platform admins.
// It returns a reusable evaluation context so recomputation does not re-fetch
// valid roles or affected accounts.
func (h *Handler) checkBreakGlassGroupChange(ctx context.Context, w http.ResponseWriter, targetGroupID string, projectedGroup *store.SCIMGroupRecord, affected []string) (scimRoleEvalCtx, bool) {
	uniqueIDs := dedupeStrings(affected)
	if len(uniqueIDs) == 0 {
		return scimRoleEvalCtx{}, true
	}
	validRoles, err := h.validRoleSet(ctx)
	if err != nil {
		writeSCIMInternalError(w, "load valid roles", err)
		return scimRoleEvalCtx{}, false
	}
	accounts, err := h.store.ListAccountsByIDs(ctx, uniqueIDs)
	if err != nil {
		writeSCIMInternalError(w, "load accounts for break-glass check", err)
		return scimRoleEvalCtx{}, false
	}
	evalCtx := scimRoleEvalCtx{
		validRoles: validRoles,
		groupRoles: h.scimConfig().GroupRoles,
		accounts:   accounts,
	}
	var demotedAdmins []string
	for _, accountID := range uniqueIDs {
		acc, ok := accounts[accountID]
		if !ok || !acc.IsActive() || !hasPlatformAdminRole(acc.Roles) {
			continue
		}
		if acc.ManagedBy != scimManagedBy {
			continue
		}
		groups, err := h.store.ListAccountSCIMGroups(ctx, accountID)
		if err != nil {
			writeSCIMInternalError(w, "list account scim groups", err)
			return scimRoleEvalCtx{}, false
		}
		projected := make([]store.SCIMGroupRecord, 0, len(groups)+1)
		for _, g := range groups {
			if g.ID == targetGroupID {
				continue
			}
			projected = append(projected, g)
		}
		if projectedGroup != nil && slices.Contains(projectedGroup.Members, accountID) {
			projected = append(projected, *projectedGroup)
		}
		newRoles := mapSCIMGroupRoles(projected, evalCtx.groupRoles, evalCtx.validRoles)
		if !hasPlatformAdminRole(newRoles) {
			demotedAdmins = append(demotedAdmins, accountID)
		}
	}
	if len(demotedAdmins) == 0 {
		return evalCtx, true
	}
	activeCount, err := h.store.CountActivePlatformAdmins(ctx)
	if err != nil {
		writeSCIMInternalError(w, "count active platform admins", err)
		return scimRoleEvalCtx{}, false
	}
	if activeCount-len(demotedAdmins) < 1 {
		for _, aid := range demotedAdmins {
			audit.Record(ctx, h.store, audit.Event{
				ActorID:      scimActorID,
				Action:       "scim.break_glass_blocked",
				ResourceType: "account",
				ResourceID:   aid,
				Summary:      fmt.Sprintf("Blocked SCIM group change removing platform-admin from last active admin %s", aid),
			})
		}
		writeSCIMError(w, http.StatusBadRequest, "mutability", "Cannot remove platform-admin role from the last active platform administrator")
		return scimRoleEvalCtx{}, false
	}
	return evalCtx, true
}

func (h *Handler) recomputeManagedAccountsRoles(ctx context.Context, accountIDs []string) error {
	return h.recomputeManagedAccountsRolesWithCtx(ctx, nil, accountIDs)
}

func (h *Handler) recomputeManagedAccountsRolesWithCtx(ctx context.Context, evalCtx *scimRoleEvalCtx, accountIDs []string) error {
	uniqueIDs := dedupeStrings(accountIDs)
	if len(uniqueIDs) == 0 {
		return nil
	}
	var validRoles map[string]bool
	var groupRoles map[string]string
	var accounts map[string]store.AccountRecord
	if evalCtx != nil && evalCtx.validRoles != nil {
		validRoles = evalCtx.validRoles
		groupRoles = evalCtx.groupRoles
		accounts = evalCtx.accounts
	} else {
		var err error
		validRoles, err = h.validRoleSet(ctx)
		if err != nil {
			return err
		}
		groupRoles = h.scimConfig().GroupRoles
		accounts, err = h.store.ListAccountsByIDs(ctx, uniqueIDs)
		if err != nil {
			return err
		}
	}
	for _, accountID := range uniqueIDs {
		acc, ok := accounts[accountID]
		if !ok {
			continue
		}
		if acc.ManagedBy != scimManagedBy {
			continue
		}
		groups, err := h.store.ListAccountSCIMGroups(ctx, accountID)
		if err != nil {
			return err
		}
		newRoles := mapSCIMGroupRoles(groups, groupRoles, validRoles)
		if sameStringSet(acc.Roles, newRoles) {
			continue
		}
		acc.Roles = newRoles
		if err := h.store.UpsertAccount(ctx, acc); err != nil {
			return err
		}
		audit.Record(ctx, h.store, audit.Event{
			ActorID:      scimActorID,
			Action:       "scim.user_upserted",
			ResourceType: "account",
			ResourceID:   acc.ID,
			Summary:      fmt.Sprintf("Recomputed SCIM roles for %s (%s)", acc.ID, strings.Join(newRoles, ",")),
		})
	}
	return nil
}
