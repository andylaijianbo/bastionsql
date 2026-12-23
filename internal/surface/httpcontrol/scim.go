package httpcontrol

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/bastionsql/bastionsql/internal/governance"
	"github.com/bastionsql/bastionsql/internal/kernel/ids"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
	"github.com/bastionsql/bastionsql/internal/surface/httpx"
	"github.com/go-chi/chi/v5"
)

const (
	scimContentType        = "application/scim+json"
	scimSchemaUser         = "urn:ietf:params:scim:schemas:core:2.0:User"
	scimSchemaGroup        = "urn:ietf:params:scim:schemas:core:2.0:Group"
	scimSchemaListResponse = "urn:ietf:params:scim:api:messages:2.0:ListResponse"
	scimSchemaPatchOp      = "urn:ietf:params:scim:api:messages:2.0:PatchOp"
	scimSchemaError        = "urn:ietf:params:scim:api:messages:2.0:Error"
	scimSchemaSPConfig     = "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"
	scimSchemaSchema       = "urn:ietf:params:scim:schemas:core:2.0:Schema"
	scimManagedBy          = "scim"
	scimActorID            = "scim"
)

// SCIMConfig configures SCIM 2.0 bearer authentication and group-to-role mapping.
type SCIMConfig struct {
	Token      string
	GroupRoles map[string]string
}

type scimState struct {
	mu  sync.RWMutex
	cfg SCIMConfig
}

func newSCIMState() *scimState {
	return &scimState{}
}

func (h *Handler) SetSCIMConfig(cfg SCIMConfig) {
	if h == nil {
		return
	}
	if h.scim == nil {
		h.scim = newSCIMState()
	}
	cleanRoles := make(map[string]string, len(cfg.GroupRoles))
	for k, v := range cfg.GroupRoles {
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if k != "" && v != "" {
			cleanRoles[k] = v
		}
	}
	h.scim.mu.Lock()
	h.scim.cfg = SCIMConfig{
		Token:      strings.TrimSpace(cfg.Token),
		GroupRoles: cleanRoles,
	}
	h.scim.mu.Unlock()
}

func (h *Handler) scimConfig() SCIMConfig {
	if h == nil || h.scim == nil {
		return SCIMConfig{}
	}
	h.scim.mu.RLock()
	cfg := h.scim.cfg
	h.scim.mu.RUnlock()
	return cfg
}

func (h *Handler) mountSCIM(r chi.Router) {
	r.Route("/scim/v2", func(scim chi.Router) {
		scim.Use(h.scimAuthMiddleware)
		scim.Get("/ServiceProviderConfig", h.handleSCIMServiceProviderConfig)
		scim.Get("/Schemas", h.handleSCIMSchemas)
		scim.Get("/Users", h.handleSCIMListUsers)
		scim.Post("/Users", h.handleSCIMCreateUser)
		scim.Get("/Users/{id}", h.handleSCIMGetUser)
		scim.Put("/Users/{id}", h.handleSCIMPutUser)
		scim.Patch("/Users/{id}", h.handleSCIMPatchUser)
		scim.Delete("/Users/{id}", h.handleSCIMDeleteUser)
		scim.Get("/Groups", h.handleSCIMListGroups)
		scim.Post("/Groups", h.handleSCIMCreateGroup)
		scim.Get("/Groups/{id}", h.handleSCIMGetGroup)
		scim.Put("/Groups/{id}", h.handleSCIMPutGroup)
		scim.Patch("/Groups/{id}", h.handleSCIMPatchGroup)
		scim.Delete("/Groups/{id}", h.handleSCIMDeleteGroup)
	})
}

func (h *Handler) scimAuthMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cfg := h.scimConfig()
		if cfg.Token == "" {
			writeSCIMError(w, http.StatusNotFound, "", "SCIM directory sync is not configured")
			return
		}
		tok := strings.TrimSpace(httpx.ExtractBearerToken(r))
		if tok == "" {
			writeSCIMError(w, http.StatusUnauthorized, "", "Missing SCIM bearer token")
			return
		}
		expected := sha256.Sum256([]byte(cfg.Token))
		actual := sha256.Sum256([]byte(tok))
		if subtle.ConstantTimeCompare(expected[:], actual[:]) != 1 {
			writeSCIMError(w, http.StatusUnauthorized, "", "Invalid SCIM bearer token")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func writeSCIMJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", scimContentType)
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeSCIMError(w http.ResponseWriter, status int, scimType, detail string) {
	body := map[string]any{
		"schemas": []string{scimSchemaError},
		"status":  strconv.Itoa(status),
		"detail":  detail,
	}
	if scimType != "" {
		body["scimType"] = scimType
	}
	writeSCIMJSON(w, status, body)
}

func writeSCIMInternalError(w http.ResponseWriter, msg string, err error) {
	slog.Error("SCIM internal error", "op", msg, "error", err)
	writeSCIMError(w, http.StatusInternalServerError, "", "Internal server error")
}

func decodeSCIMJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	if err := httpx.DecodeJSON(w, r, httpx.DefaultMaxJSONBytes, dst); err != nil {
		writeSCIMError(w, http.StatusBadRequest, "invalidSyntax", "Request body must be a valid JSON object")
		return false
	}
	return true
}

type scimMeta struct {
	ResourceType string `json:"resourceType"`
	Created      string `json:"created,omitempty"`
	LastModified string `json:"lastModified,omitempty"`
	Location     string `json:"location,omitempty"`
}

type scimUserName struct {
	Formatted  string `json:"formatted,omitempty"`
	FamilyName string `json:"familyName,omitempty"`
	GivenName  string `json:"givenName,omitempty"`
}

type scimEmail struct {
	Value   string `json:"value"`
	Type    string `json:"type,omitempty"`
	Primary bool   `json:"primary,omitempty"`
}

type scimMemberRef struct {
	Value   string `json:"value"`
	Display string `json:"display,omitempty"`
	Ref     string `json:"$ref,omitempty"`
}

type scimUser struct {
	Schemas     []string        `json:"schemas"`
	ID          string          `json:"id"`
	ExternalID  string          `json:"externalId,omitempty"`
	UserName    string          `json:"userName"`
	Name        *scimUserName   `json:"name,omitempty"`
	DisplayName string          `json:"displayName,omitempty"`
	Emails      []scimEmail     `json:"emails,omitempty"`
	Active      bool            `json:"active"`
	Groups      []scimMemberRef `json:"groups,omitempty"`
	Meta        scimMeta        `json:"meta"`
}

type scimGroup struct {
	Schemas     []string        `json:"schemas"`
	ID          string          `json:"id"`
	ExternalID  string          `json:"externalId,omitempty"`
	DisplayName string          `json:"displayName"`
	Members     []scimMemberRef `json:"members"`
	Meta        scimMeta        `json:"meta"`
}

type scimPatchRequest struct {
	Schemas    []string      `json:"schemas"`
	Operations []scimPatchOp `json:"Operations"`
}

type scimPatchOp struct {
	Op    string          `json:"op"`
	Path  string          `json:"path"`
	Value json.RawMessage `json:"value"`
}

var (
	scimEqFilterRe       = regexp.MustCompile(`(?i)^\s*([a-zA-Z0-9._:]+)\s+eq\s+(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s]+))\s*$`)
	scimMemberPathFilter = regexp.MustCompile(`(?i)^members\[\s*value\s+eq\s+(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\]]+))\s*\]$`)
	scimSlugSanitizer    = regexp.MustCompile(`[^a-z0-9._-]+`)
)

func parseSCIMEqFilter(raw string) (attr, val string, ok bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", "", true
	}
	m := scimEqFilterRe.FindStringSubmatch(raw)
	if m == nil {
		return "", "", false
	}
	attr = strings.ToLower(m[1])
	switch {
	case m[2] != "":
		val = unescapeSCIMQuoted(m[2])
	case m[3] != "":
		val = unescapeSCIMQuoted(m[3])
	default:
		val = m[4]
	}
	return attr, val, true
}

func unescapeSCIMQuoted(s string) string {
	s = strings.ReplaceAll(s, `\"`, `"`)
	s = strings.ReplaceAll(s, `\'`, `'`)
	s = strings.ReplaceAll(s, `\\`, `\`)
	return s
}

func scimPagination(r *http.Request) (startIndex, count int) {
	startIndex = 1
	count = 100
	if raw := strings.TrimSpace(r.URL.Query().Get("startIndex")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n >= 1 {
			startIndex = n
		}
	}
	if raw := strings.TrimSpace(r.URL.Query().Get("count")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n >= 0 {
			count = n
		}
	}
	if count > 500 {
		count = 500
	}
	return startIndex, count
}

func paginateSlice[T any](items []T, startIndex, count int) (page []T, total int) {
	total = len(items)
	offset := startIndex - 1
	if offset >= total || count == 0 {
		return []T{}, total
	}
	end := offset + count
	if end > total {
		end = total
	}
	return items[offset:end], total
}

func normalizeSCIMAccountID(userName string) string {
	s := strings.ToLower(strings.TrimSpace(userName))
	if ids.ValidSlug(s) {
		return s
	}
	s = scimSlugSanitizer.ReplaceAllString(s, "_")
	s = strings.TrimLeft(s, "._-")
	s = strings.TrimRight(s, "._-")
	if len(s) > 64 {
		s = s[:64]
	}
	if !ids.ValidSlug(s) {
		sum := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(userName))))
		return fmt.Sprintf("scim_%x", sum[:8])
	}
	return s
}

func resolveSCIMDisplayName(displayName string, name *scimUserName, fallback string) string {
	if s := strings.TrimSpace(displayName); s != "" {
		return s
	}
	if name != nil {
		if s := strings.TrimSpace(name.Formatted); s != "" {
			return s
		}
		joined := strings.TrimSpace(strings.TrimSpace(name.GivenName) + " " + strings.TrimSpace(name.FamilyName))
		if joined != "" {
			return joined
		}
	}
	return strings.TrimSpace(fallback)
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

func isDuplicateErr(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "unique constraint") || strings.Contains(msg, "duplicate key") || strings.Contains(msg, "constraint failed: accounts.external_id") || strings.Contains(msg, "constraint failed: scim_groups.display_name")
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

func (h *Handler) accountToSCIMUser(ctx context.Context, acc *store.AccountRecord) (scimUser, error) {
	groups, err := h.store.ListAccountSCIMGroups(ctx, acc.ID)
	if err != nil {
		return scimUser{}, err
	}
	refs := make([]scimMemberRef, 0, len(groups))
	for _, g := range groups {
		refs = append(refs, scimMemberRef{
			Value:   g.ID,
			Display: g.DisplayName,
			Ref:     "/scim/v2/Groups/" + g.ID,
		})
	}
	var created, modified string
	if !acc.CreatedAt.IsZero() {
		created = acc.CreatedAt.UTC().Format(time.RFC3339)
	}
	if !acc.UpdatedAt.IsZero() {
		modified = acc.UpdatedAt.UTC().Format(time.RFC3339)
	}
	return scimUser{
		Schemas:     []string{scimSchemaUser},
		ID:          acc.ID,
		ExternalID:  acc.ExternalID,
		UserName:    acc.ID,
		Name:        &scimUserName{Formatted: acc.Name},
		DisplayName: acc.Name,
		Active:      acc.IsActive(),
		Groups:      refs,
		Meta: scimMeta{
			ResourceType: "User",
			Created:      created,
			LastModified: modified,
			Location:     "/scim/v2/Users/" + acc.ID,
		},
	}, nil
}

func (h *Handler) groupToSCIMGroup(ctx context.Context, g *store.SCIMGroupRecord) scimGroup {
	members := make([]scimMemberRef, 0, len(g.Members))
	for _, mid := range g.Members {
		display := ""
		if acc, err := h.store.GetAccount(ctx, mid); err == nil && acc != nil {
			display = acc.Name
		}
		members = append(members, scimMemberRef{
			Value:   mid,
			Display: display,
			Ref:     "/scim/v2/Users/" + mid,
		})
	}
	var created, modified string
	if !g.CreatedAt.IsZero() {
		created = g.CreatedAt.UTC().Format(time.RFC3339)
	}
	if !g.UpdatedAt.IsZero() {
		modified = g.UpdatedAt.UTC().Format(time.RFC3339)
	}
	return scimGroup{
		Schemas:     []string{scimSchemaGroup},
		ID:          g.ID,
		ExternalID:  g.ExternalID,
		DisplayName: g.DisplayName,
		Members:     members,
		Meta: scimMeta{
			ResourceType: "Group",
			Created:      created,
			LastModified: modified,
			Location:     "/scim/v2/Groups/" + g.ID,
		},
	}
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
func (h *Handler) checkBreakGlassGroupChange(ctx context.Context, w http.ResponseWriter, targetGroupID string, projectedGroup *store.SCIMGroupRecord, affected []string) bool {
	if len(affected) == 0 {
		return true
	}
	validRoles, err := h.validRoleSet(ctx)
	if err != nil {
		writeSCIMInternalError(w, "load valid roles", err)
		return false
	}
	groupRoles := h.scimConfig().GroupRoles
	var demotedAdmins []string
	seen := make(map[string]bool, len(affected))
	for _, accountID := range affected {
		accountID = strings.TrimSpace(accountID)
		if accountID == "" || seen[accountID] {
			continue
		}
		seen[accountID] = true
		acc, err := h.store.GetAccount(ctx, accountID)
		if err != nil {
			writeSCIMInternalError(w, "load account for break-glass check", err)
			return false
		}
		if acc == nil || !acc.IsActive() || !hasPlatformAdminRole(acc.Roles) {
			continue
		}
		if acc.ManagedBy != scimManagedBy {
			continue
		}
		groups, err := h.store.ListAccountSCIMGroups(ctx, accountID)
		if err != nil {
			writeSCIMInternalError(w, "list account scim groups", err)
			return false
		}
		projected := make([]store.SCIMGroupRecord, 0, len(groups)+1)
		for _, g := range groups {
			if g.ID == targetGroupID {
				continue
			}
			projected = append(projected, g)
		}
		if projectedGroup != nil && containsString(projectedGroup.Members, accountID) {
			projected = append(projected, *projectedGroup)
		}
		newRoles := mapSCIMGroupRoles(projected, groupRoles, validRoles)
		if !hasPlatformAdminRole(newRoles) {
			demotedAdmins = append(demotedAdmins, accountID)
		}
	}
	if len(demotedAdmins) == 0 {
		return true
	}
	activeCount, err := h.store.CountActivePlatformAdmins(ctx)
	if err != nil {
		writeSCIMInternalError(w, "count active platform admins", err)
		return false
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
		return false
	}
	return true
}

func (h *Handler) recomputeManagedAccountsRoles(ctx context.Context, accountIDs []string) error {
	if len(accountIDs) == 0 {
		return nil
	}
	validRoles, err := h.validRoleSet(ctx)
	if err != nil {
		return err
	}
	groupRoles := h.scimConfig().GroupRoles
	seen := make(map[string]bool, len(accountIDs))
	for _, accountID := range accountIDs {
		accountID = strings.TrimSpace(accountID)
		if accountID == "" || seen[accountID] {
			continue
		}
		seen[accountID] = true
		acc, err := h.store.GetAccount(ctx, accountID)
		if err != nil || acc == nil {
			if err != nil {
				return err
			}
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
		if err := h.store.UpsertAccount(ctx, *acc); err != nil {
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

func (h *Handler) handleSCIMServiceProviderConfig(w http.ResponseWriter, _ *http.Request) {
	writeSCIMJSON(w, http.StatusOK, map[string]any{
		"schemas":        []string{scimSchemaSPConfig},
		"patch":          map[string]any{"supported": true},
		"bulk":           map[string]any{"supported": false, "maxOperations": 0, "maxPayloadSize": 0},
		"filter":         map[string]any{"supported": true, "maxResults": 200},
		"changePassword": map[string]any{"supported": false},
		"sort":           map[string]any{"supported": false},
		"etag":           map[string]any{"supported": false},
		"authenticationSchemes": []map[string]any{{
			"type":        "oauthbearertoken",
			"name":        "OAuth Bearer Token",
			"description": "Authentication using the OAuth 2.0 Bearer Token Standard",
			"specUri":     "https://www.rfc-editor.org/info/rfc6750",
			"primary":     true,
		}},
		"meta": scimMeta{
			ResourceType: "ServiceProviderConfig",
			Location:     "/scim/v2/ServiceProviderConfig",
		},
	})
}

func (h *Handler) handleSCIMSchemas(w http.ResponseWriter, _ *http.Request) {
	resources := []map[string]any{
		{
			"schemas":     []string{scimSchemaSchema},
			"id":          scimSchemaUser,
			"name":        "User",
			"description": "User Account",
			"attributes": []map[string]any{
				{"name": "userName", "type": "string", "multiValued": false, "required": true, "uniqueness": "server", "mutability": "readWrite"},
				{"name": "externalId", "type": "string", "multiValued": false, "required": false, "uniqueness": "none", "mutability": "readWrite"},
				{"name": "displayName", "type": "string", "multiValued": false, "required": false, "mutability": "readWrite"},
				{"name": "name", "type": "complex", "multiValued": false, "required": false, "mutability": "readWrite"},
				{"name": "active", "type": "boolean", "multiValued": false, "required": false, "mutability": "readWrite"},
				{"name": "groups", "type": "complex", "multiValued": true, "required": false, "mutability": "readOnly"},
			},
			"meta": scimMeta{ResourceType: "Schema", Location: "/scim/v2/Schemas/" + scimSchemaUser},
		},
		{
			"schemas":     []string{scimSchemaSchema},
			"id":          scimSchemaGroup,
			"name":        "Group",
			"description": "Group",
			"attributes": []map[string]any{
				{"name": "displayName", "type": "string", "multiValued": false, "required": true, "uniqueness": "server", "mutability": "readWrite"},
				{"name": "externalId", "type": "string", "multiValued": false, "required": false, "uniqueness": "none", "mutability": "readWrite"},
				{"name": "members", "type": "complex", "multiValued": true, "required": false, "mutability": "readWrite"},
			},
			"meta": scimMeta{ResourceType: "Schema", Location: "/scim/v2/Schemas/" + scimSchemaGroup},
		},
	}
	writeSCIMJSON(w, http.StatusOK, map[string]any{
		"schemas":      []string{scimSchemaListResponse},
		"totalResults": len(resources),
		"startIndex":   1,
		"itemsPerPage": len(resources),
		"Resources":    resources,
	})
}

func (h *Handler) handleSCIMListUsers(w http.ResponseWriter, r *http.Request) {
	attr, val, ok := parseSCIMEqFilter(r.URL.Query().Get("filter"))
	if !ok {
		writeSCIMError(w, http.StatusBadRequest, "invalidFilter", "Unsupported SCIM filter expression")
		return
	}
	if attr != "" && attr != "username" && attr != "externalid" && attr != "id" {
		writeSCIMError(w, http.StatusBadRequest, "invalidFilter", "Unsupported filter attribute: "+attr)
		return
	}

	var matched []store.AccountRecord
	switch attr {
	case "externalid":
		acc, err := h.store.GetAccountByExternalID(r.Context(), val)
		if err != nil {
			writeSCIMInternalError(w, "lookup account by externalId", err)
			return
		}
		if acc != nil {
			matched = append(matched, *acc)
		}
	case "username", "id":
		acc, err := h.store.GetAccount(r.Context(), normalizeSCIMAccountID(val))
		if err != nil {
			writeSCIMInternalError(w, "lookup account by userName", err)
			return
		}
		if acc == nil && val != normalizeSCIMAccountID(val) {
			acc, err = h.store.GetAccount(r.Context(), strings.TrimSpace(val))
			if err != nil {
				writeSCIMInternalError(w, "lookup account by raw userName", err)
				return
			}
		}
		if acc != nil {
			matched = append(matched, *acc)
		}
	default:
		all, err := h.store.ListAccounts(r.Context())
		if err != nil {
			writeSCIMInternalError(w, "list accounts", err)
			return
		}
		matched = all
	}

	startIndex, count := scimPagination(r)
	page, total := paginateSlice(matched, startIndex, count)
	resources := make([]scimUser, 0, len(page))
	for i := range page {
		u, err := h.accountToSCIMUser(r.Context(), &page[i])
		if err != nil {
			writeSCIMInternalError(w, "build scim user", err)
			return
		}
		resources = append(resources, u)
	}
	writeSCIMJSON(w, http.StatusOK, map[string]any{
		"schemas":      []string{scimSchemaListResponse},
		"totalResults": total,
		"startIndex":   startIndex,
		"itemsPerPage": len(resources),
		"Resources":    resources,
	})
}

func (h *Handler) handleSCIMCreateUser(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Schemas     []string      `json:"schemas"`
		ExternalID  string        `json:"externalId"`
		UserName    string        `json:"userName"`
		DisplayName string        `json:"displayName"`
		Name        *scimUserName `json:"name"`
		Active      *bool         `json:"active"`
	}
	if !decodeSCIMJSON(w, r, &body) {
		return
	}
	userName := strings.TrimSpace(body.UserName)
	if userName == "" {
		writeSCIMError(w, http.StatusBadRequest, "invalidValue", "userName is required")
		return
	}
	id := normalizeSCIMAccountID(userName)
	extID := strings.TrimSpace(body.ExternalID)
	displayName := resolveSCIMDisplayName(body.DisplayName, body.Name, userName)
	active := true
	if body.Active != nil {
		active = *body.Active
	}
	status := store.StatusActive
	if !active {
		status = store.StatusDisabled
	}

	if extID != "" {
		byExt, err := h.store.GetAccountByExternalID(r.Context(), extID)
		if err != nil {
			writeSCIMInternalError(w, "lookup account by externalId", err)
			return
		}
		if byExt != nil {
			writeSCIMError(w, http.StatusConflict, "uniqueness", "A user with this externalId already exists")
			return
		}
	}

	existing, err := h.store.GetAccount(r.Context(), id)
	if err != nil {
		writeSCIMInternalError(w, "lookup account by id", err)
		return
	}
	if existing != nil {
		if existing.ManagedBy == scimManagedBy || (existing.ExternalID != "" && existing.ExternalID != extID) {
			writeSCIMError(w, http.StatusConflict, "uniqueness", "User already exists")
			return
		}
		if existing.IsActive() && !active {
			if !h.checkBreakGlassAccount(r.Context(), w, existing, "deactivate") {
				return
			}
		}
		wasActive := existing.IsActive()
		existing.Name = text.FirstNonEmpty(displayName, existing.Name)
		existing.Status = status
		existing.ExternalID = text.FirstNonEmpty(extID, existing.ExternalID)
		existing.ManagedBy = scimManagedBy
		if len(existing.Roles) == 0 {
			existing.Roles = []string{rbac.RoleViewer}
		}
		if err := h.store.UpsertAccount(r.Context(), *existing); err != nil {
			if isDuplicateErr(err) {
				writeSCIMError(w, http.StatusConflict, "uniqueness", "User conflict")
				return
			}
			writeSCIMInternalError(w, "link scim user", err)
			return
		}
		if wasActive && !active {
			if err := h.store.RevokeAccountAccess(r.Context(), existing.ID, scimActorID, time.Now().UTC()); err != nil {
				writeSCIMInternalError(w, "revoke deactivated account access", err)
				return
			}
		}
		audit.Record(r.Context(), h.store, audit.Event{
			ActorID:      scimActorID,
			Action:       "scim.user_upserted",
			ResourceType: "account",
			ResourceID:   existing.ID,
			Summary:      fmt.Sprintf("Linked existing account %s to SCIM", existing.ID),
		})
		saved, err := h.store.GetAccount(r.Context(), existing.ID)
		if err != nil || saved == nil {
			writeSCIMInternalError(w, "reload linked scim user", err)
			return
		}
		u, err := h.accountToSCIMUser(r.Context(), saved)
		if err != nil {
			writeSCIMInternalError(w, "build scim user", err)
			return
		}
		writeSCIMJSON(w, http.StatusCreated, u)
		return
	}

	acc := store.AccountRecord{
		ID:         id,
		Name:       displayName,
		Kind:       store.KindHuman,
		Roles:      []string{rbac.RoleViewer},
		Status:     status,
		ExternalID: extID,
		ManagedBy:  scimManagedBy,
	}
	if err := h.store.UpsertAccount(r.Context(), acc); err != nil {
		if isDuplicateErr(err) {
			writeSCIMError(w, http.StatusConflict, "uniqueness", "User already exists")
			return
		}
		writeSCIMInternalError(w, "create scim user", err)
		return
	}
	audit.Record(r.Context(), h.store, audit.Event{
		ActorID:      scimActorID,
		Action:       "scim.user_upserted",
		ResourceType: "account",
		ResourceID:   id,
		Summary:      fmt.Sprintf("Provisioned SCIM user %s", id),
	})
	saved, err := h.store.GetAccount(r.Context(), id)
	if err != nil || saved == nil {
		writeSCIMInternalError(w, "reload scim user", err)
		return
	}
	u, err := h.accountToSCIMUser(r.Context(), saved)
	if err != nil {
		writeSCIMInternalError(w, "build scim user", err)
		return
	}
	writeSCIMJSON(w, http.StatusCreated, u)
}

func (h *Handler) handleSCIMGetUser(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	acc, err := h.store.GetAccount(r.Context(), id)
	if err != nil {
		writeSCIMInternalError(w, "get account", err)
		return
	}
	if acc == nil {
		writeSCIMError(w, http.StatusNotFound, "", "User not found")
		return
	}
	u, err := h.accountToSCIMUser(r.Context(), acc)
	if err != nil {
		writeSCIMInternalError(w, "build scim user", err)
		return
	}
	writeSCIMJSON(w, http.StatusOK, u)
}

func (h *Handler) handleSCIMPutUser(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	existing, err := h.store.GetAccount(r.Context(), id)
	if err != nil {
		writeSCIMInternalError(w, "get account", err)
		return
	}
	if existing == nil {
		writeSCIMError(w, http.StatusNotFound, "", "User not found")
		return
	}
	var body struct {
		Schemas     []string      `json:"schemas"`
		ExternalID  string        `json:"externalId"`
		UserName    string        `json:"userName"`
		DisplayName string        `json:"displayName"`
		Name        *scimUserName `json:"name"`
		Active      *bool         `json:"active"`
	}
	if !decodeSCIMJSON(w, r, &body) {
		return
	}
	extID := strings.TrimSpace(body.ExternalID)
	if extID != "" && extID != existing.ExternalID {
		byExt, err := h.store.GetAccountByExternalID(r.Context(), extID)
		if err != nil {
			writeSCIMInternalError(w, "lookup account by externalId", err)
			return
		}
		if byExt != nil && byExt.ID != existing.ID {
			writeSCIMError(w, http.StatusConflict, "uniqueness", "A user with this externalId already exists")
			return
		}
	}
	wasActive := existing.IsActive()
	newActive := wasActive
	if body.Active != nil {
		newActive = *body.Active
	}
	if wasActive && !newActive {
		if !h.checkBreakGlassAccount(r.Context(), w, existing, "deactivate") {
			return
		}
	}
	existing.Name = text.FirstNonEmpty(resolveSCIMDisplayName(body.DisplayName, body.Name, ""), existing.Name)
	if extID != "" {
		existing.ExternalID = extID
	}
	existing.ManagedBy = scimManagedBy
	if newActive {
		existing.Status = store.StatusActive
	} else {
		existing.Status = store.StatusDisabled
	}
	if err := h.store.UpsertAccount(r.Context(), *existing); err != nil {
		if isDuplicateErr(err) {
			writeSCIMError(w, http.StatusConflict, "uniqueness", "User conflict")
			return
		}
		writeSCIMInternalError(w, "update scim user", err)
		return
	}
	if wasActive && !newActive {
		if err := h.store.RevokeAccountAccess(r.Context(), existing.ID, scimActorID, time.Now().UTC()); err != nil {
			writeSCIMInternalError(w, "revoke deactivated account access", err)
			return
		}
		audit.Record(r.Context(), h.store, audit.Event{
			ActorID:      scimActorID,
			Action:       "scim.user_deactivated",
			ResourceType: "account",
			ResourceID:   existing.ID,
			Summary:      fmt.Sprintf("Deactivated SCIM user %s", existing.ID),
		})
	} else {
		audit.Record(r.Context(), h.store, audit.Event{
			ActorID:      scimActorID,
			Action:       "scim.user_upserted",
			ResourceType: "account",
			ResourceID:   existing.ID,
			Summary:      fmt.Sprintf("Updated SCIM user %s", existing.ID),
		})
	}
	saved, err := h.store.GetAccount(r.Context(), existing.ID)
	if err != nil || saved == nil {
		writeSCIMInternalError(w, "reload scim user", err)
		return
	}
	u, err := h.accountToSCIMUser(r.Context(), saved)
	if err != nil {
		writeSCIMInternalError(w, "build scim user", err)
		return
	}
	writeSCIMJSON(w, http.StatusOK, u)
}

func (h *Handler) handleSCIMPatchUser(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	existing, err := h.store.GetAccount(r.Context(), id)
	if err != nil {
		writeSCIMInternalError(w, "get account", err)
		return
	}
	if existing == nil {
		writeSCIMError(w, http.StatusNotFound, "", "User not found")
		return
	}
	var req scimPatchRequest
	if !decodeSCIMJSON(w, r, &req) {
		return
	}
	wasActive := existing.IsActive()
	newActive := wasActive
	newName := existing.Name
	newExtID := existing.ExternalID

	applyField := func(path string, val json.RawMessage) bool {
		switch strings.ToLower(strings.TrimSpace(path)) {
		case "active":
			b, ok := parseSCIMBool(val)
			if !ok {
				writeSCIMError(w, http.StatusBadRequest, "invalidValue", "active must be a boolean")
				return false
			}
			newActive = b
		case "displayname":
			var s string
			if err := json.Unmarshal(val, &s); err != nil {
				writeSCIMError(w, http.StatusBadRequest, "invalidValue", "displayName must be a string")
				return false
			}
			if trimmed := strings.TrimSpace(s); trimmed != "" {
				newName = trimmed
			}
		case "name.formatted":
			var s string
			if err := json.Unmarshal(val, &s); err != nil {
				writeSCIMError(w, http.StatusBadRequest, "invalidValue", "name.formatted must be a string")
				return false
			}
			if trimmed := strings.TrimSpace(s); trimmed != "" {
				newName = trimmed
			}
		case "name":
			var nm scimUserName
			if err := json.Unmarshal(val, &nm); err != nil {
				writeSCIMError(w, http.StatusBadRequest, "invalidValue", "name must be an object")
				return false
			}
			if resolved := resolveSCIMDisplayName("", &nm, ""); resolved != "" {
				newName = resolved
			}
		case "externalid":
			var s string
			if err := json.Unmarshal(val, &s); err != nil {
				writeSCIMError(w, http.StatusBadRequest, "invalidValue", "externalId must be a string")
				return false
			}
			if trimmed := strings.TrimSpace(s); trimmed != "" {
				newExtID = trimmed
			}
		}
		return true
	}

	for _, op := range req.Operations {
		verb := strings.ToLower(strings.TrimSpace(op.Op))
		if verb != "add" && verb != "replace" && verb != "remove" {
			writeSCIMError(w, http.StatusBadRequest, "invalidValue", "Unsupported patch operation: "+op.Op)
			return
		}
		if verb == "remove" {
			continue
		}
		path := strings.TrimSpace(op.Path)
		if path == "" {
			var obj map[string]json.RawMessage
			if err := json.Unmarshal(op.Value, &obj); err != nil {
				writeSCIMError(w, http.StatusBadRequest, "invalidValue", "Patch value must be an object when path is omitted")
				return
			}
			for k, v := range obj {
				if !applyField(k, v) {
					return
				}
			}
			continue
		}
		if !applyField(path, op.Value) {
			return
		}
	}

	if newExtID != "" && newExtID != existing.ExternalID {
		byExt, err := h.store.GetAccountByExternalID(r.Context(), newExtID)
		if err != nil {
			writeSCIMInternalError(w, "lookup account by externalId", err)
			return
		}
		if byExt != nil && byExt.ID != existing.ID {
			writeSCIMError(w, http.StatusConflict, "uniqueness", "A user with this externalId already exists")
			return
		}
	}
	if wasActive && !newActive {
		if !h.checkBreakGlassAccount(r.Context(), w, existing, "deactivate") {
			return
		}
	}
	existing.Name = newName
	existing.ExternalID = newExtID
	existing.ManagedBy = scimManagedBy
	if newActive {
		existing.Status = store.StatusActive
	} else {
		existing.Status = store.StatusDisabled
	}
	if err := h.store.UpsertAccount(r.Context(), *existing); err != nil {
		if isDuplicateErr(err) {
			writeSCIMError(w, http.StatusConflict, "uniqueness", "User conflict")
			return
		}
		writeSCIMInternalError(w, "patch scim user", err)
		return
	}
	if wasActive && !newActive {
		if err := h.store.RevokeAccountAccess(r.Context(), existing.ID, scimActorID, time.Now().UTC()); err != nil {
			writeSCIMInternalError(w, "revoke deactivated account access", err)
			return
		}
		audit.Record(r.Context(), h.store, audit.Event{
			ActorID:      scimActorID,
			Action:       "scim.user_deactivated",
			ResourceType: "account",
			ResourceID:   existing.ID,
			Summary:      fmt.Sprintf("Deactivated SCIM user %s", existing.ID),
		})
	} else {
		audit.Record(r.Context(), h.store, audit.Event{
			ActorID:      scimActorID,
			Action:       "scim.user_upserted",
			ResourceType: "account",
			ResourceID:   existing.ID,
			Summary:      fmt.Sprintf("Patched SCIM user %s", existing.ID),
		})
	}
	saved, err := h.store.GetAccount(r.Context(), existing.ID)
	if err != nil || saved == nil {
		writeSCIMInternalError(w, "reload scim user", err)
		return
	}
	u, err := h.accountToSCIMUser(r.Context(), saved)
	if err != nil {
		writeSCIMInternalError(w, "build scim user", err)
		return
	}
	writeSCIMJSON(w, http.StatusOK, u)
}

func (h *Handler) handleSCIMDeleteUser(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	existing, err := h.store.GetAccount(r.Context(), id)
	if err != nil {
		writeSCIMInternalError(w, "get account", err)
		return
	}
	if existing == nil {
		writeSCIMError(w, http.StatusNotFound, "", "User not found")
		return
	}
	if existing.IsActive() {
		if !h.checkBreakGlassAccount(r.Context(), w, existing, "delete") {
			return
		}
	}
	existing.Status = store.StatusDisabled
	existing.ManagedBy = scimManagedBy
	if err := h.store.UpsertAccount(r.Context(), *existing); err != nil {
		writeSCIMInternalError(w, "deactivate scim user", err)
		return
	}
	if err := h.store.RevokeAccountAccess(r.Context(), existing.ID, scimActorID, time.Now().UTC()); err != nil {
		writeSCIMInternalError(w, "revoke deleted account access", err)
		return
	}
	audit.Record(r.Context(), h.store, audit.Event{
		ActorID:      scimActorID,
		Action:       "scim.user_deactivated",
		ResourceType: "account",
		ResourceID:   existing.ID,
		Summary:      fmt.Sprintf("Deactivated SCIM user %s via DELETE", existing.ID),
	})
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) handleSCIMListGroups(w http.ResponseWriter, r *http.Request) {
	attr, val, ok := parseSCIMEqFilter(r.URL.Query().Get("filter"))
	if !ok {
		writeSCIMError(w, http.StatusBadRequest, "invalidFilter", "Unsupported SCIM filter expression")
		return
	}
	if attr != "" && attr != "displayname" && attr != "externalid" && attr != "id" {
		writeSCIMError(w, http.StatusBadRequest, "invalidFilter", "Unsupported filter attribute: "+attr)
		return
	}
	all, err := h.store.ListSCIMGroups(r.Context())
	if err != nil {
		writeSCIMInternalError(w, "list scim groups", err)
		return
	}
	matched := make([]store.SCIMGroupRecord, 0, len(all))
	for _, g := range all {
		switch attr {
		case "":
			matched = append(matched, g)
		case "displayname":
			if strings.EqualFold(g.DisplayName, val) {
				matched = append(matched, g)
			}
		case "externalid":
			if g.ExternalID != "" && g.ExternalID == val {
				matched = append(matched, g)
			}
		case "id":
			if g.ID == val {
				matched = append(matched, g)
			}
		}
	}
	startIndex, count := scimPagination(r)
	page, total := paginateSlice(matched, startIndex, count)
	resources := make([]scimGroup, 0, len(page))
	for i := range page {
		resources = append(resources, h.groupToSCIMGroup(r.Context(), &page[i]))
	}
	writeSCIMJSON(w, http.StatusOK, map[string]any{
		"schemas":      []string{scimSchemaListResponse},
		"totalResults": total,
		"startIndex":   startIndex,
		"itemsPerPage": len(resources),
		"Resources":    resources,
	})
}

func (h *Handler) handleSCIMCreateGroup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Schemas     []string        `json:"schemas"`
		ID          string          `json:"id"`
		ExternalID  string          `json:"externalId"`
		DisplayName string          `json:"displayName"`
		Members     []scimMemberRef `json:"members"`
	}
	if !decodeSCIMJSON(w, r, &body) {
		return
	}
	displayName := strings.TrimSpace(body.DisplayName)
	if displayName == "" {
		writeSCIMError(w, http.StatusBadRequest, "invalidValue", "displayName is required")
		return
	}
	existing, err := h.store.ListSCIMGroups(r.Context())
	if err != nil {
		writeSCIMInternalError(w, "list scim groups", err)
		return
	}
	for _, g := range existing {
		if strings.EqualFold(g.DisplayName, displayName) {
			writeSCIMError(w, http.StatusConflict, "uniqueness", "Group displayName already exists")
			return
		}
	}
	id := strings.TrimSpace(body.ID)
	if id == "" {
		id = ids.New("grp_", 8)
	}
	members := dedupeStrings(memberRefIDs(body.Members))
	rec := store.SCIMGroupRecord{
		ID:          id,
		ExternalID:  strings.TrimSpace(body.ExternalID),
		DisplayName: displayName,
		Members:     members,
	}
	if err := h.store.UpsertSCIMGroup(r.Context(), rec); err != nil {
		if isDuplicateErr(err) {
			writeSCIMError(w, http.StatusConflict, "uniqueness", "Group already exists")
			return
		}
		writeSCIMInternalError(w, "create scim group", err)
		return
	}
	if err := h.recomputeManagedAccountsRoles(r.Context(), members); err != nil {
		writeSCIMInternalError(w, "recompute member roles", err)
		return
	}
	audit.Record(r.Context(), h.store, audit.Event{
		ActorID:      scimActorID,
		Action:       "scim.group_upserted",
		ResourceType: "scim_group",
		ResourceID:   id,
		Summary:      fmt.Sprintf("Created SCIM group %s (%s)", id, displayName),
	})
	saved, err := h.store.GetSCIMGroup(r.Context(), id)
	if err != nil || saved == nil {
		writeSCIMInternalError(w, "reload scim group", err)
		return
	}
	writeSCIMJSON(w, http.StatusCreated, h.groupToSCIMGroup(r.Context(), saved))
}

func (h *Handler) handleSCIMGetGroup(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	g, err := h.store.GetSCIMGroup(r.Context(), id)
	if err != nil {
		writeSCIMInternalError(w, "get scim group", err)
		return
	}
	if g == nil {
		writeSCIMError(w, http.StatusNotFound, "", "Group not found")
		return
	}
	writeSCIMJSON(w, http.StatusOK, h.groupToSCIMGroup(r.Context(), g))
}

func (h *Handler) handleSCIMPutGroup(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	existing, err := h.store.GetSCIMGroup(r.Context(), id)
	if err != nil {
		writeSCIMInternalError(w, "get scim group", err)
		return
	}
	if existing == nil {
		writeSCIMError(w, http.StatusNotFound, "", "Group not found")
		return
	}
	var body struct {
		Schemas     []string        `json:"schemas"`
		ExternalID  string          `json:"externalId"`
		DisplayName string          `json:"displayName"`
		Members     []scimMemberRef `json:"members"`
	}
	if !decodeSCIMJSON(w, r, &body) {
		return
	}
	displayName := strings.TrimSpace(body.DisplayName)
	if displayName == "" {
		writeSCIMError(w, http.StatusBadRequest, "invalidValue", "displayName is required")
		return
	}
	members := dedupeStrings(memberRefIDs(body.Members))
	affected := dedupeStrings(append(append([]string(nil), existing.Members...), members...))
	projected := store.SCIMGroupRecord{
		ID:          id,
		ExternalID:  strings.TrimSpace(body.ExternalID),
		DisplayName: displayName,
		Members:     members,
	}
	if !h.checkBreakGlassGroupChange(r.Context(), w, id, &projected, affected) {
		return
	}
	if err := h.store.UpsertSCIMGroup(r.Context(), projected); err != nil {
		if isDuplicateErr(err) {
			writeSCIMError(w, http.StatusConflict, "uniqueness", "Group displayName already exists")
			return
		}
		writeSCIMInternalError(w, "update scim group", err)
		return
	}
	if err := h.recomputeManagedAccountsRoles(r.Context(), affected); err != nil {
		writeSCIMInternalError(w, "recompute member roles", err)
		return
	}
	audit.Record(r.Context(), h.store, audit.Event{
		ActorID:      scimActorID,
		Action:       "scim.group_upserted",
		ResourceType: "scim_group",
		ResourceID:   id,
		Summary:      fmt.Sprintf("Updated SCIM group %s (%s)", id, displayName),
	})
	if !sameStringSet(existing.Members, members) {
		audit.Record(r.Context(), h.store, audit.Event{
			ActorID:      scimActorID,
			Action:       "scim.members_updated",
			ResourceType: "scim_group",
			ResourceID:   id,
			Summary:      fmt.Sprintf("Replaced members of SCIM group %s", id),
		})
	}
	saved, err := h.store.GetSCIMGroup(r.Context(), id)
	if err != nil || saved == nil {
		writeSCIMInternalError(w, "reload scim group", err)
		return
	}
	writeSCIMJSON(w, http.StatusOK, h.groupToSCIMGroup(r.Context(), saved))
}

func (h *Handler) handleSCIMPatchGroup(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	existing, err := h.store.GetSCIMGroup(r.Context(), id)
	if err != nil {
		writeSCIMInternalError(w, "get scim group", err)
		return
	}
	if existing == nil {
		writeSCIMError(w, http.StatusNotFound, "", "Group not found")
		return
	}
	var req scimPatchRequest
	if !decodeSCIMJSON(w, r, &req) {
		return
	}
	newDisplay := existing.DisplayName
	newExtID := existing.ExternalID
	memberSet := make(map[string]bool, len(existing.Members))
	for _, m := range existing.Members {
		memberSet[m] = true
	}
	membersChanged := false
	metaChanged := false

	for _, op := range req.Operations {
		verb := strings.ToLower(strings.TrimSpace(op.Op))
		if verb != "add" && verb != "replace" && verb != "remove" {
			writeSCIMError(w, http.StatusBadRequest, "invalidValue", "Unsupported patch operation: "+op.Op)
			return
		}
		path := strings.TrimSpace(op.Path)
		lowerPath := strings.ToLower(path)

		if path == "" {
			var obj map[string]json.RawMessage
			if err := json.Unmarshal(op.Value, &obj); err != nil {
				writeSCIMError(w, http.StatusBadRequest, "invalidValue", "Patch value must be an object when path is omitted")
				return
			}
			for k, v := range obj {
				switch strings.ToLower(strings.TrimSpace(k)) {
				case "displayname":
					var s string
					if err := json.Unmarshal(v, &s); err == nil && strings.TrimSpace(s) != "" {
						newDisplay = strings.TrimSpace(s)
						metaChanged = true
					}
				case "externalid":
					var s string
					if err := json.Unmarshal(v, &s); err == nil {
						newExtID = strings.TrimSpace(s)
						metaChanged = true
					}
				case "members":
					idsList, ok := parseSCIMMemberValues(v)
					if !ok {
						writeSCIMError(w, http.StatusBadRequest, "invalidValue", "Invalid members value")
						return
					}
					applyMemberPatch(memberSet, verb, idsList)
					membersChanged = true
				}
			}
			continue
		}

		if m := scimMemberPathFilter.FindStringSubmatch(path); m != nil && verb == "remove" {
			target := ""
			switch {
			case m[1] != "":
				target = unescapeSCIMQuoted(m[1])
			case m[2] != "":
				target = unescapeSCIMQuoted(m[2])
			default:
				target = strings.TrimSpace(m[3])
			}
			if target != "" {
				delete(memberSet, target)
				membersChanged = true
			}
			continue
		}

		switch lowerPath {
		case "displayname":
			if verb == "remove" {
				writeSCIMError(w, http.StatusBadRequest, "invalidValue", "displayName cannot be removed")
				return
			}
			var s string
			if err := json.Unmarshal(op.Value, &s); err != nil || strings.TrimSpace(s) == "" {
				writeSCIMError(w, http.StatusBadRequest, "invalidValue", "displayName must be a non-empty string")
				return
			}
			newDisplay = strings.TrimSpace(s)
			metaChanged = true
		case "externalid":
			if verb == "remove" {
				newExtID = ""
				metaChanged = true
				continue
			}
			var s string
			if err := json.Unmarshal(op.Value, &s); err != nil {
				writeSCIMError(w, http.StatusBadRequest, "invalidValue", "externalId must be a string")
				return
			}
			newExtID = strings.TrimSpace(s)
			metaChanged = true
		case "members":
			if verb == "remove" && len(strings.TrimSpace(string(op.Value))) == 0 {
				clear(memberSet)
				membersChanged = true
				continue
			}
			idsList, ok := parseSCIMMemberValues(op.Value)
			if !ok {
				writeSCIMError(w, http.StatusBadRequest, "invalidValue", "Invalid members value")
				return
			}
			applyMemberPatch(memberSet, verb, idsList)
			membersChanged = true
		}
	}

	newMembers := make([]string, 0, len(memberSet))
	for m := range memberSet {
		newMembers = append(newMembers, m)
	}
	sort.Strings(newMembers)
	affected := dedupeStrings(append(append([]string(nil), existing.Members...), newMembers...))

	projected := store.SCIMGroupRecord{
		ID:          id,
		ExternalID:  newExtID,
		DisplayName: newDisplay,
		Members:     newMembers,
	}
	if !h.checkBreakGlassGroupChange(r.Context(), w, id, &projected, affected) {
		return
	}
	if metaChanged {
		if err := h.store.UpsertSCIMGroup(r.Context(), projected); err != nil {
			if isDuplicateErr(err) {
				writeSCIMError(w, http.StatusConflict, "uniqueness", "Group displayName already exists")
				return
			}
			writeSCIMInternalError(w, "update scim group metadata", err)
			return
		}
		audit.Record(r.Context(), h.store, audit.Event{
			ActorID:      scimActorID,
			Action:       "scim.group_upserted",
			ResourceType: "scim_group",
			ResourceID:   id,
			Summary:      fmt.Sprintf("Patched SCIM group %s (%s)", id, newDisplay),
		})
	} else if membersChanged {
		if err := h.store.ReplaceSCIMGroupMembers(r.Context(), id, newMembers); err != nil {
			if errors.Is(err, store.ErrNotFound) {
				writeSCIMError(w, http.StatusNotFound, "", "Group not found")
				return
			}
			writeSCIMInternalError(w, "replace scim group members", err)
			return
		}
	}
	if membersChanged {
		audit.Record(r.Context(), h.store, audit.Event{
			ActorID:      scimActorID,
			Action:       "scim.members_updated",
			ResourceType: "scim_group",
			ResourceID:   id,
			Summary:      fmt.Sprintf("Updated members of SCIM group %s", id),
		})
	}
	if err := h.recomputeManagedAccountsRoles(r.Context(), affected); err != nil {
		writeSCIMInternalError(w, "recompute member roles", err)
		return
	}
	saved, err := h.store.GetSCIMGroup(r.Context(), id)
	if err != nil || saved == nil {
		writeSCIMInternalError(w, "reload scim group", err)
		return
	}
	writeSCIMJSON(w, http.StatusOK, h.groupToSCIMGroup(r.Context(), saved))
}

func (h *Handler) handleSCIMDeleteGroup(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	existing, err := h.store.GetSCIMGroup(r.Context(), id)
	if err != nil {
		writeSCIMInternalError(w, "get scim group", err)
		return
	}
	if existing == nil {
		writeSCIMError(w, http.StatusNotFound, "", "Group not found")
		return
	}
	formerMembers := append([]string(nil), existing.Members...)
	if !h.checkBreakGlassGroupChange(r.Context(), w, id, nil, formerMembers) {
		return
	}
	if err := h.store.DeleteSCIMGroup(r.Context(), id); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeSCIMError(w, http.StatusNotFound, "", "Group not found")
			return
		}
		writeSCIMInternalError(w, "delete scim group", err)
		return
	}
	if err := h.recomputeManagedAccountsRoles(r.Context(), formerMembers); err != nil {
		writeSCIMInternalError(w, "recompute former member roles", err)
		return
	}
	audit.Record(r.Context(), h.store, audit.Event{
		ActorID:      scimActorID,
		Action:       "scim.group_deleted",
		ResourceType: "scim_group",
		ResourceID:   id,
		Summary:      fmt.Sprintf("Deleted SCIM group %s (%s)", id, existing.DisplayName),
	})
	w.WriteHeader(http.StatusNoContent)
}

func parseSCIMBool(raw json.RawMessage) (bool, bool) {
	var b bool
	if err := json.Unmarshal(raw, &b); err == nil {
		return b, true
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		switch strings.ToLower(strings.TrimSpace(s)) {
		case "true":
			return true, true
		case "false":
			return false, true
		}
	}
	return false, false
}

func parseSCIMMemberValues(raw json.RawMessage) ([]string, bool) {
	var list []scimMemberRef
	if err := json.Unmarshal(raw, &list); err == nil {
		return dedupeStrings(memberRefIDs(list)), true
	}
	var single scimMemberRef
	if err := json.Unmarshal(raw, &single); err == nil && strings.TrimSpace(single.Value) != "" {
		return []string{strings.TrimSpace(single.Value)}, true
	}
	var strList []string
	if err := json.Unmarshal(raw, &strList); err == nil {
		return dedupeStrings(strList), true
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil && strings.TrimSpace(s) != "" {
		return []string{strings.TrimSpace(s)}, true
	}
	return nil, false
}

func applyMemberPatch(memberSet map[string]bool, verb string, idsList []string) {
	switch verb {
	case "add":
		for _, id := range idsList {
			memberSet[id] = true
		}
	case "remove":
		for _, id := range idsList {
			delete(memberSet, id)
		}
	case "replace":
		clear(memberSet)
		for _, id := range idsList {
			memberSet[id] = true
		}
	}
}

func memberRefIDs(refs []scimMemberRef) []string {
	out := make([]string, 0, len(refs))
	for _, ref := range refs {
		if id := strings.TrimSpace(ref.Value); id != "" {
			out = append(out, id)
		}
	}
	return out
}

func dedupeStrings(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		v := strings.TrimSpace(raw)
		if v == "" || seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	return out
}

func sameStringSet(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	setA := make(map[string]bool, len(a))
	for _, v := range a {
		setA[v] = true
	}
	for _, v := range b {
		if !setA[v] {
			return false
		}
	}
	return true
}
