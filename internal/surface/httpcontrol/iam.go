package httpcontrol

import (
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
	"github.com/go-chi/chi/v5"
)

func (h *Handler) handleListAccounts(w http.ResponseWriter, r *http.Request) {
	list, err := h.store.ListAccounts(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	items := make([]map[string]any, len(list))
	for i := range list {
		items[i] = accountDTO(&list[i])
	}
	writeList(w, r, items, nil)
}

func mapNotFoundErr(err error, msg string) error {
	if errors.Is(err, store.ErrNotFound) {
		return berr.New(berr.CodeNotFound, msg)
	}
	return err
}

func (h *Handler) upsertAccount(r *http.Request, actor *store.AccountRecord, body struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Kind       string   `json:"kind"`
	Roles      []string `json:"roles"`
	Team       string   `json:"team"`
	Department string   `json:"department"`
	Region     string   `json:"region"`
	Status     string   `json:"status"`
	Password   string   `json:"password"`
}) (any, error) {
	id := strings.ToLower(strings.TrimSpace(text.FirstNonEmpty(body.ID, ids.New("acc_", 5))))
	name := strings.TrimSpace(body.Name)
	if !ids.ValidSlug(id) || name == "" {
		return nil, berr.New(berr.CodeValidationFailed, "valid slug id and name are required")
	}
	kind := strings.ToLower(text.FirstNonEmpty(body.Kind, store.KindHuman))
	if kind != store.KindHuman && kind != store.KindService {
		return nil, berr.New(berr.CodeValidationFailed, "kind must be human or service")
	}
	status := strings.ToLower(text.FirstNonEmpty(body.Status, store.StatusActive))
	if status != store.StatusActive && status != store.StatusDisabled {
		return nil, berr.New(berr.CodeValidationFailed, "status must be active or disabled")
	}
	if len(body.Roles) == 0 {
		return nil, berr.New(berr.CodeValidationFailed, "at least one role is required")
	}
	validRoles := map[string]bool{}
	for _, br := range governance.BuiltinRoles() {
		validRoles[br.ID] = true
	}
	if custom, err := h.store.ListRoles(r.Context()); err == nil {
		for _, cr := range custom {
			validRoles[cr.ID] = true
		}
	}
	cleanRoles := make([]string, 0, len(body.Roles))
	assignsPlatformAdmin := false
	for _, rl := range body.Roles {
		rl = strings.TrimSpace(rl)
		if !validRoles[rl] {
			return nil, berr.New(berr.CodeValidationFailed, "Unknown role: "+rl)
		}
		if strings.EqualFold(rl, rbac.RolePlatformAdmin) || strings.EqualFold(rl, rbac.RoleAdmin) {
			assignsPlatformAdmin = true
		}
		cleanRoles = append(cleanRoles, rl)
	}
	if assignsPlatformAdmin && !governance.HasAnyRole(actor) {
		return nil, berr.New(berr.CodeForbidden, "Only platform-admin can assign admin or platform-admin roles")
	}
	pwHash := ""
	if existing, _ := h.store.GetAccount(r.Context(), id); existing != nil {
		pwHash = existing.PasswordHash
	}
	if strings.TrimSpace(body.Password) != "" {
		hPw, err := authn.HashPassword(body.Password)
		if err != nil {
			return nil, err
		}
		pwHash = hPw
	}
	acc := store.AccountRecord{
		ID: id, Name: name, Kind: kind, Roles: cleanRoles,
		Team: strings.TrimSpace(body.Team), Department: strings.TrimSpace(body.Department),
		Region: strings.TrimSpace(body.Region), Status: status, PasswordHash: pwHash,
	}
	if err := h.store.UpsertAccount(r.Context(), acc); err != nil {
		return nil, err
	}
	audit.Record(r.Context(), h.store, audit.Event{ActorID: actor.ID, Action: "account.upserted", ResourceType: "account", ResourceID: id, Summary: fmt.Sprintf("Upserted account %s (%s)", id, strings.Join(cleanRoles, ","))})
	saved, err := h.store.GetAccount(r.Context(), id)
	if err != nil || saved == nil {
		return nil, err
	}
	return accountDTO(saved), nil
}

func (h *Handler) updateAccountStatus(r *http.Request, actor *store.AccountRecord, body struct {
	Status string `json:"status"`
}) (any, error) {
	targetID := strings.TrimSpace(chi.URLParam(r, "id"))
	status := strings.ToLower(strings.TrimSpace(body.Status))
	if status != store.StatusActive && status != store.StatusDisabled {
		return nil, berr.New(berr.CodeValidationFailed, "status must be active or disabled")
	}
	if targetID == actor.ID && status == store.StatusDisabled {
		return nil, berr.New(berr.CodeValidationFailed, "Cannot disable your own active account")
	}
	acc, err := h.store.GetAccount(r.Context(), targetID)
	if err != nil {
		return nil, err
	}
	if acc == nil {
		return nil, berr.New(berr.CodeNotFound, "Account not found")
	}
	acc.Status = status
	if err := h.store.UpsertAccount(r.Context(), *acc); err != nil {
		return nil, err
	}
	if status == store.StatusDisabled {
		if err := h.store.RevokeAccountAccess(r.Context(), targetID, actor.ID, time.Now().UTC()); err != nil {
			return nil, err
		}
	}
	audit.Record(r.Context(), h.store, audit.Event{ActorID: actor.ID, Action: "account.status_changed", ResourceType: "account", ResourceID: targetID, Summary: fmt.Sprintf("Account %s status set to %s", targetID, status)})
	if updated, err := h.store.GetAccount(r.Context(), targetID); err == nil && updated != nil {
		acc = updated
	}
	return accountDTO(acc), nil
}

func (h *Handler) revokeAccountSessions(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	targetID := strings.TrimSpace(chi.URLParam(r, "id"))
	acc, err := h.store.GetAccount(r.Context(), targetID)
	if err != nil {
		return nil, err
	}
	if acc == nil {
		return nil, berr.New(berr.CodeNotFound, "Account not found")
	}
	at := time.Now().UTC()
	if err := h.store.RevokeAccountAccess(r.Context(), targetID, actor.ID, at); err != nil {
		return nil, mapNotFoundErr(err, "Account not found")
	}
	return map[string]any{"revoked": true, "accountId": targetID, "tokensRevokedBefore": at}, nil
}

func (h *Handler) updateConsumerStatus(r *http.Request, actor *store.AccountRecord, body struct {
	Status string `json:"status"`
}) (any, error) {
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	status := strings.ToLower(strings.TrimSpace(body.Status))
	if status != store.StatusActive && status != store.StatusDisabled {
		return nil, berr.New(berr.CodeValidationFailed, "status must be active or disabled")
	}
	cons, err := h.store.GetConsumer(r.Context(), id)
	if err != nil {
		return nil, err
	}
	if cons == nil {
		return nil, berr.New(berr.CodeNotFound, "Consumer not found")
	}
	cons.Status = status
	if status == store.StatusDisabled {
		now := time.Now().UTC()
		cons.RevokedAt = &now
	} else {
		cons.RevokedAt = nil
	}
	if err := h.store.UpsertConsumer(r.Context(), *cons); err != nil {
		return nil, err
	}
	if h.execSvc != nil {
		h.execSvc.Catalog().Invalidate()
	}
	audit.Record(r.Context(), h.store, audit.Event{ActorID: actor.ID, Action: "consumer.status_changed", ResourceType: "consumer", ResourceID: id, Summary: fmt.Sprintf("Consumer %s status set to %s", id, status)})
	return h.store.GetConsumer(r.Context(), id)
}

func (h *Handler) handleListAuthorTokens(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
	targetID := chi.URLParam(r, "id")
	if actor.ID != targetID && (h.gov == nil || !h.gov.HasPermission(r.Context(), actor, rbac.PermIAMManage)) {
		httpx.WriteError(w, r, berr.New(berr.CodeForbidden, "Cannot view another user's author tokens"))
		return
	}
	items, err := h.store.ListAuthorTokens(r.Context(), targetID)
	writeList(w, r, items, err)
}

const (
	defaultAuthorTokenTTL = 7 * 24 * time.Hour
	minAuthorTokenTTL     = 5 * time.Minute
	maxAuthorTokenTTL     = 30 * 24 * time.Hour
)

// authorTokenTTL resolves the lifetime requested for a new author token.
// Author tokens are never permanent: see credentialTTL for the policy.
func authorTokenTTL(seconds, days int) (time.Duration, error) {
	return credentialTTL(seconds, days, defaultAuthorTokenTTL, minAuthorTokenTTL, maxAuthorTokenTTL, "token")
}

func (h *Handler) issueAuthorToken(r *http.Request, actor *store.AccountRecord, body struct {
	Name             string `json:"name"`
	ExpiresInDays    int    `json:"expiresInDays"`
	ExpiresInSeconds int    `json:"expiresInSeconds"`
}) (any, error) {
	targetID := chi.URLParam(r, "id")
	if actor.ID != targetID && (h.gov == nil || !h.gov.HasPermission(r.Context(), actor, rbac.PermIAMManage)) {
		return nil, berr.New(berr.CodeForbidden, "Cannot issue author tokens for another user")
	}
	target, err := h.store.GetAccount(r.Context(), targetID)
	if err != nil {
		return nil, err
	}
	if target == nil {
		return nil, berr.New(berr.CodeNotFound, "Account not found")
	}
	ttl, err := authorTokenTTL(body.ExpiresInSeconds, body.ExpiresInDays)
	if err != nil {
		return nil, err
	}
	minted := authn.NewAuthorToken()
	exp := time.Now().UTC().Add(ttl)
	tok := store.AuthorTokenRecord{
		ID: ids.New("atok_", 8), AccountID: targetID,
		Name: text.FirstNonEmpty(body.Name, "cli-token"), Prefix: minted.Prefix,
		TokenHash: minted.Hash, ExpiresAt: &exp,
	}
	if err := h.store.CreateAuthorToken(r.Context(), tok); err != nil {
		return nil, err
	}
	audit.Record(r.Context(), h.store, audit.Event{ActorID: actor.ID, Action: "account.token_issued", ResourceType: "author_token", ResourceID: tok.ID, Summary: fmt.Sprintf("Author token issued for %s, expires %s", targetID, exp.Format(time.RFC3339))})
	return map[string]any{"tokenId": tok.ID, "accountId": targetID, "name": tok.Name, "prefix": tok.Prefix, "token": minted.Raw, "expiresAt": tok.ExpiresAt, "expiresInSeconds": int(ttl / time.Second)}, nil
}

func (h *Handler) revokeAuthorToken(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	id := chi.URLParam(r, "id")
	if h.gov == nil || !h.gov.HasPermission(r.Context(), actor, rbac.PermIAMManage) {
		owned, err := h.store.ListAuthorTokens(r.Context(), actor.ID)
		if err != nil {
			return nil, err
		}
		isMine := false
		for _, t := range owned {
			if t.ID == id {
				isMine = true
				break
			}
		}
		if !isMine {
			return nil, berr.New(berr.CodeForbidden, "Cannot revoke another user's author token")
		}
	}
	if err := h.store.RevokeAuthorToken(r.Context(), id, actor.ID); err != nil {
		return nil, mapNotFoundErr(err, "Author token not found")
	}
	return map[string]any{"revoked": true, "id": id}, nil
}

// revokeAccountToken is the /api/v2 token revocation. Unlike v1's
// DELETE /author-tokens/{id}, the token must belong to the account in the path,
// so a token id from another account is reported as not found and is not revoked.
func (h *Handler) revokeAccountToken(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	accountID, id := chi.URLParam(r, "id"), chi.URLParam(r, "tokenId")
	if actor.ID != accountID && (h.gov == nil || !h.gov.HasPermission(r.Context(), actor, rbac.PermIAMManage)) {
		return nil, berr.New(berr.CodeForbidden, "Cannot revoke another user's author token")
	}
	owned, err := h.store.ListAuthorTokens(r.Context(), accountID)
	if err != nil {
		return nil, err
	}
	if !slices.ContainsFunc(owned, func(t store.AuthorTokenRecord) bool { return t.ID == id }) {
		return nil, berr.New(berr.CodeNotFound, "Author token not found")
	}
	if err := h.store.RevokeAuthorToken(r.Context(), id, actor.ID); err != nil {
		return nil, mapNotFoundErr(err, "Author token not found")
	}
	return map[string]any{"revoked": true, "id": id}, nil
}

func (h *Handler) revokeCredential(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	id := chi.URLParam(r, "id")
	if err := h.store.RevokeConsumerCredential(r.Context(), id, actor.ID); err != nil {
		return nil, mapNotFoundErr(err, "Consumer credential not found")
	}
	if h.execSvc != nil {
		h.execSvc.Catalog().Invalidate()
	}
	return map[string]any{"revoked": true, "id": id}, nil
}

func (h *Handler) revokeBinding(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	id := chi.URLParam(r, "id")
	if err := h.store.RevokeBinding(r.Context(), id, actor.ID); err != nil {
		return nil, mapNotFoundErr(err, "Access binding not found")
	}
	if h.execSvc != nil {
		h.execSvc.Catalog().Invalidate()
	}
	return map[string]any{"revoked": true, "id": id}, nil
}

func (h *Handler) handleListRoles(w http.ResponseWriter, r *http.Request) {
	custom, err := h.store.ListRoles(r.Context())
	writeRes(w, r, map[string]any{
		"permissions": governance.PermissionCatalog(),
		"builtin":     governance.BuiltinRoles(),
		"custom":      custom,
	}, err)
}

func (h *Handler) upsertRole(r *http.Request, actor *store.AccountRecord, body struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Permissions []string `json:"permissions"`
}) (any, error) {
	id := strings.ToLower(strings.TrimSpace(body.ID))
	name := strings.TrimSpace(body.Name)
	if !ids.ValidSlug(id) || name == "" || len(body.Permissions) == 0 {
		return nil, berr.New(berr.CodeValidationFailed, "valid role id, name, and at least one permission are required")
	}
	if governance.IsBuiltinRole(id) {
		return nil, berr.New(berr.CodeValidationFailed, "Cannot overwrite built-in system role: "+id)
	}
	cleanPerms := make([]string, 0, len(body.Permissions))
	for _, p := range body.Permissions {
		p = strings.TrimSpace(p)
		if !rbac.IsPermission(p) {
			return nil, berr.New(berr.CodeValidationFailed, "Unknown permission key: "+p)
		}
		cleanPerms = append(cleanPerms, p)
	}
	rec := store.RoleRecord{ID: id, Name: name, Description: strings.TrimSpace(body.Description), Permissions: cleanPerms, CreatedBy: actor.ID}
	if err := h.store.UpsertRole(r.Context(), rec); err != nil {
		return nil, err
	}
	audit.Record(r.Context(), h.store, audit.Event{ActorID: actor.ID, Action: "role.upserted", ResourceType: "role", ResourceID: id, Summary: fmt.Sprintf("Upserted custom RBAC role %s", id)})
	return rec, nil
}

func (h *Handler) deleteRole(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	id := chi.URLParam(r, "id")
	if err := h.store.DeleteRole(r.Context(), id); err != nil {
		return nil, mapNotFoundErr(err, "Custom role not found")
	}
	audit.Record(r.Context(), h.store, audit.Event{ActorID: actor.ID, Action: "role.deleted", ResourceType: "role", ResourceID: id, Summary: "Deleted custom RBAC role"})
	return map[string]any{"deleted": true, "id": id}, nil
}

func (h *Handler) handleGetPolicy(w http.ResponseWriter, r *http.Request) {
	pol := h.gov.Policy()
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"policy": pol})
}

func accountDTO(a *store.AccountRecord) map[string]any {
	if a == nil {
		return nil
	}
	return map[string]any{"id": a.ID, "name": a.Name, "kind": a.Kind, "roles": a.Roles, "team": a.Team, "department": a.Department, "region": a.Region, "status": a.Status}
}
