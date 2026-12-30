package httpcontrol

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
	"github.com/go-chi/chi/v5"
)

var scimMemberPathFilter = regexp.MustCompile(`(?i)^members\[\s*value\s+eq\s+(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\]]+))\s*\]$`)

type scimGroupUpsertRequest struct {
	Schemas     []string        `json:"schemas"`
	ID          string          `json:"id"`
	ExternalID  string          `json:"externalId"`
	DisplayName string          `json:"displayName"`
	Members     []scimMemberRef `json:"members"`
}

func (h *Handler) groupToSCIMGroup(ctx context.Context, g *store.SCIMGroupRecord) scimGroup {
	accounts, err := h.store.ListAccountsByIDs(ctx, dedupeStrings(g.Members))
	if err != nil {
		accounts = nil
	}
	return buildSCIMGroup(g, accounts)
}

func buildSCIMGroup(g *store.SCIMGroupRecord, accounts map[string]store.AccountRecord) scimGroup {
	members := make([]scimMemberRef, 0, len(g.Members))
	for _, mid := range g.Members {
		display := ""
		if acc, ok := accounts[mid]; ok {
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

func (h *Handler) reloadAndWriteSCIMGroup(ctx context.Context, w http.ResponseWriter, status int, id string) {
	saved, err := h.store.GetSCIMGroup(ctx, id)
	if err != nil || saved == nil {
		writeSCIMInternalError(w, "reload scim group", err)
		return
	}
	writeSCIMJSON(w, status, h.groupToSCIMGroup(ctx, saved))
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
	var allMemberIDs []string
	for i := range page {
		allMemberIDs = append(allMemberIDs, page[i].Members...)
	}
	accounts, err := h.store.ListAccountsByIDs(r.Context(), dedupeStrings(allMemberIDs))
	if err != nil {
		writeSCIMInternalError(w, "list group member accounts", err)
		return
	}
	resources := make([]scimGroup, 0, len(page))
	for i := range page {
		resources = append(resources, buildSCIMGroup(&page[i], accounts))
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
	var body scimGroupUpsertRequest
	if !decodeSCIMJSON(w, r, &body) {
		return
	}
	displayName := strings.TrimSpace(body.DisplayName)
	if displayName == "" {
		writeSCIMError(w, http.StatusBadRequest, "invalidValue", "displayName is required")
		return
	}
	existing, err := h.store.GetSCIMGroupByDisplayName(r.Context(), displayName)
	if err != nil {
		writeSCIMInternalError(w, "lookup scim group by displayName", err)
		return
	}
	if existing != nil {
		writeSCIMError(w, http.StatusConflict, "uniqueness", "Group displayName already exists")
		return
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
	h.reloadAndWriteSCIMGroup(r.Context(), w, http.StatusCreated, id)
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
	var body scimGroupUpsertRequest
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
	evalCtx, ok := h.checkBreakGlassGroupChange(r.Context(), w, id, &projected, affected)
	if !ok {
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
	if err := h.recomputeManagedAccountsRolesWithCtx(r.Context(), &evalCtx, affected); err != nil {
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
	h.reloadAndWriteSCIMGroup(r.Context(), w, http.StatusOK, id)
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
	evalCtx, ok := h.checkBreakGlassGroupChange(r.Context(), w, id, &projected, affected)
	if !ok {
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
	if err := h.recomputeManagedAccountsRolesWithCtx(r.Context(), &evalCtx, affected); err != nil {
		writeSCIMInternalError(w, "recompute member roles", err)
		return
	}
	h.reloadAndWriteSCIMGroup(r.Context(), w, http.StatusOK, id)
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
	evalCtx, ok := h.checkBreakGlassGroupChange(r.Context(), w, id, nil, formerMembers)
	if !ok {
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
	if err := h.recomputeManagedAccountsRolesWithCtx(r.Context(), &evalCtx, formerMembers); err != nil {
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
