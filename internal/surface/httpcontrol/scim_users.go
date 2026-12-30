package httpcontrol

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
	"github.com/go-chi/chi/v5"
)

var scimSlugSanitizer = regexp.MustCompile(`[^a-z0-9._-]+`)

type scimUserUpsertRequest struct {
	Schemas     []string      `json:"schemas"`
	ExternalID  string        `json:"externalId"`
	UserName    string        `json:"userName"`
	DisplayName string        `json:"displayName"`
	Name        *scimUserName `json:"name"`
	Active      *bool         `json:"active"`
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

func (h *Handler) accountToSCIMUser(ctx context.Context, acc *store.AccountRecord) (scimUser, error) {
	groupsByAcc, err := h.store.ListAccountSCIMGroupRefs(ctx, []string{acc.ID})
	if err != nil {
		return scimUser{}, err
	}
	return buildSCIMUser(acc, groupsByAcc[acc.ID]), nil
}

func buildSCIMUser(acc *store.AccountRecord, groups []store.SCIMGroupRecord) scimUser {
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
	}
}

func (h *Handler) checkSCIMExternalIDConflict(ctx context.Context, w http.ResponseWriter, extID, excludeAccountID string) bool {
	if extID == "" {
		return true
	}
	byExt, err := h.store.GetAccountByExternalID(ctx, extID)
	if err != nil {
		writeSCIMInternalError(w, "lookup account by externalId", err)
		return false
	}
	if byExt != nil && (excludeAccountID == "" || byExt.ID != excludeAccountID) {
		writeSCIMError(w, http.StatusConflict, "uniqueness", "A user with this externalId already exists")
		return false
	}
	return true
}

func (h *Handler) saveSCIMUserAndRespond(ctx context.Context, w http.ResponseWriter, status int, acc store.AccountRecord, revokeAccess bool, auditAction, auditSummary, errOp, dupMsg string) {
	if err := h.store.UpsertAccount(ctx, acc); err != nil {
		if isDuplicateErr(err) {
			writeSCIMError(w, http.StatusConflict, "uniqueness", dupMsg)
			return
		}
		writeSCIMInternalError(w, errOp, err)
		return
	}
	if revokeAccess {
		if err := h.store.RevokeAccountAccess(ctx, acc.ID, scimActorID, time.Now().UTC()); err != nil {
			writeSCIMInternalError(w, "revoke deactivated account access", err)
			return
		}
	}
	audit.Record(ctx, h.store, audit.Event{
		ActorID:      scimActorID,
		Action:       auditAction,
		ResourceType: "account",
		ResourceID:   acc.ID,
		Summary:      auditSummary,
	})
	saved, err := h.store.GetAccount(ctx, acc.ID)
	if err != nil || saved == nil {
		writeSCIMInternalError(w, "reload scim user", err)
		return
	}
	u, err := h.accountToSCIMUser(ctx, saved)
	if err != nil {
		writeSCIMInternalError(w, "build scim user", err)
		return
	}
	writeSCIMJSON(w, status, u)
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
	pageIDs := make([]string, len(page))
	for i := range page {
		pageIDs[i] = page[i].ID
	}
	groupsByAcc, err := h.store.ListAccountSCIMGroupRefs(r.Context(), pageIDs)
	if err != nil {
		writeSCIMInternalError(w, "list scim group refs", err)
		return
	}
	resources := make([]scimUser, 0, len(page))
	for i := range page {
		resources = append(resources, buildSCIMUser(&page[i], groupsByAcc[page[i].ID]))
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
	var body scimUserUpsertRequest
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

	if !h.checkSCIMExternalIDConflict(r.Context(), w, extID, "") {
		return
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
		h.saveSCIMUserAndRespond(
			r.Context(), w, http.StatusCreated, *existing,
			wasActive && !active,
			"scim.user_upserted",
			fmt.Sprintf("Linked existing account %s to SCIM", existing.ID),
			"link scim user",
			"User conflict",
		)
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
	h.saveSCIMUserAndRespond(
		r.Context(), w, http.StatusCreated, acc,
		false,
		"scim.user_upserted",
		fmt.Sprintf("Provisioned SCIM user %s", id),
		"create scim user",
		"User already exists",
	)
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
	var body scimUserUpsertRequest
	if !decodeSCIMJSON(w, r, &body) {
		return
	}
	extID := strings.TrimSpace(body.ExternalID)
	if extID != existing.ExternalID && !h.checkSCIMExternalIDConflict(r.Context(), w, extID, existing.ID) {
		return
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
	deactivated := wasActive && !newActive
	action := "scim.user_upserted"
	summary := fmt.Sprintf("Updated SCIM user %s", existing.ID)
	if deactivated {
		action = "scim.user_deactivated"
		summary = fmt.Sprintf("Deactivated SCIM user %s", existing.ID)
	}
	h.saveSCIMUserAndRespond(r.Context(), w, http.StatusOK, *existing, deactivated, action, summary, "update scim user", "User conflict")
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

	if newExtID != existing.ExternalID && !h.checkSCIMExternalIDConflict(r.Context(), w, newExtID, existing.ID) {
		return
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
	deactivated := wasActive && !newActive
	action := "scim.user_upserted"
	summary := fmt.Sprintf("Patched SCIM user %s", existing.ID)
	if deactivated {
		action = "scim.user_deactivated"
		summary = fmt.Sprintf("Deactivated SCIM user %s", existing.ID)
	}
	h.saveSCIMUserAndRespond(r.Context(), w, http.StatusOK, *existing, deactivated, action, summary, "patch scim user", "User conflict")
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
