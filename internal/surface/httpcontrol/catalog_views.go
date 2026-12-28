package httpcontrol

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/andylaijianbo/bastionsql/internal/contract"
	"github.com/andylaijianbo/bastionsql/internal/engine/guardrails"
	"github.com/andylaijianbo/bastionsql/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/andylaijianbo/bastionsql/internal/surface/httpx"
	"github.com/go-chi/chi/v5"
)

func (h *Handler) handleSystemInfo(w http.ResponseWriter, _ *http.Request) {
	info := map[string]any{"storeDialect": h.store.Dialect()}
	if pol := h.gov.Policy(); pol != nil {
		info["approvalPolicyVersion"], info["approvalPolicyAdr"], info["approvalPolicyHash"] = pol.Version, pol.ADR, pol.Hash
	}
	if h.sysInfo != nil {
		info["role"], info["mode"], info["wasmWarmupMs"], info["schemaVersion"], info["dataPlaneUrl"] = h.sysInfo.Role(), h.sysInfo.Mode(), h.sysInfo.WasmWarmupMs(), h.sysInfo.SchemaVersion(), h.sysInfo.DataPlaneURL()
	}
	httpx.WriteJSON(w, http.StatusOK, info)
}

func (h *Handler) handleListAPIs(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
	inspect := h.canInspectDefinitions(r.Context(), actor)
	published := r.URL.Query().Get("published") == "true"
	catalogView := r.URL.Query().Get("view") == "catalog"
	releases, err := h.store.ListActiveReleases(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	var apis []store.APIRecord
	if !published || catalogView {
		apis, err = h.store.ListAPIs(r.Context())
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
	}
	if published {
		env := environment.Normalize(r.URL.Query().Get("env"))
		owners := make(map[string]store.APIRecord, len(apis))
		for _, a := range apis {
			owners[a.ID] = a
		}
		items := make([]map[string]any, 0, len(releases))
		for _, rel := range releases {
			if env != "" && rel.Environment != env {
				continue
			}
			def, err := contract.DecodeStored(rel.APIID, rel.DefinitionJSON)
			if err != nil {
				httpx.WriteError(w, r, err)
				return
			}
			item := map[string]any{"id": rel.APIID, "name": def.API.Name, "environment": rel.Environment, "activeReleaseNo": rel.ReleaseNo,
				"method": def.API.Method, "path": def.API.Path, "toolset": def.API.Toolset, "obo": def.API.Agentic != nil && def.API.Agentic.OBOEnabled}
			if catalogView {
				ir, err := contract.CompileCapabilityIR(rel.APIID, def)
				if err != nil {
					httpx.WriteError(w, r, err)
					return
				}
				item["contract"] = publishedContract(ir, rel.Environment)
				item["ownerTeam"], item["ownerId"] = owners[rel.APIID].OwnerTeam, owners[rel.APIID].OwnerID
			} else if inspect {
				item["definition"] = def
			}
			items = append(items, item)
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
		return
	}
	relByAPI := make(map[string]store.ReleaseRecord, len(releases))
	for _, rel := range releases {
		if cur, ok := relByAPI[rel.APIID]; !ok || rel.ReleaseNo > cur.ReleaseNo {
			relByAPI[rel.APIID] = rel
		}
	}
	items := make([]map[string]any, len(apis))
	for i, a := range apis {
		item := map[string]any{"id": a.ID, "name": a.Name, "ownerTeam": a.OwnerTeam, "ownerId": a.OwnerID, "activeReleaseNo": a.ActiveReleaseNo, "updatedAt": a.UpdatedAt}
		if rel, ok := relByAPI[a.ID]; ok {
			item["environment"] = rel.Environment
			if inspect && len(rel.DefinitionJSON) > 0 && json.Valid(rel.DefinitionJSON) {
				item["definition"] = json.RawMessage(rel.DefinitionJSON)
			}
		}
		// The list must expose the same definition visibility as the detail
		// view: api:read alone may browse the catalog but not read SQL,
		// upstream headers, or authoring drafts.
		if inspect {
			if len(a.DraftDefinitionJSON) > 0 && json.Valid(a.DraftDefinitionJSON) {
				item["draftDefinition"] = json.RawMessage(a.DraftDefinitionJSON)
			}
			if a.DraftUpdatedBy != "" {
				item["draftUpdatedBy"] = a.DraftUpdatedBy
			}
			if a.DraftUpdatedAt != nil {
				item["draftUpdatedAt"] = a.DraftUpdatedAt
			}
		}
		items[i] = item
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) canInspectDefinitions(ctx context.Context, actor *store.AccountRecord) bool {
	return h.hasAnyPerm(ctx, actor, rbac.PermAPIEdit, rbac.PermAPIApprove, rbac.PermAPIActivate)
}

// The catalog describes how to call a release. Build this projection explicitly
// so executor configuration and authoring data never enter a catalog response.
func publishedContract(ir *contract.CapabilityIR, env string) map[string]any {
	meta := map[string]any{
		"id": ir.APIID, "name": ir.Name, "description": ir.Desc, "kind": ir.Kind,
		"path": ir.Path, "method": ir.Method, "toolset": ir.Toolset,
		"deprecated": ir.Deprecated, "sunsetAt": ir.SunsetAt,
	}
	if ir.Agentic != nil {
		meta["agentic"] = map[string]bool{"oboEnabled": ir.Agentic.OBOEnabled, "oboRequired": ir.Agentic.OBORequired}
	}
	if ir.BusinessDomain != "" {
		meta["businessDomain"] = ir.BusinessDomain
	}
	if ir.Pagination != nil {
		meta["pagination"] = map[string]string{"mode": ir.Pagination.Mode}
	}
	if ir.Cache != nil {
		meta["cache"] = map[string]any{"enabled": ir.Cache.Enabled, "ttlSeconds": ir.Cache.TTLSeconds}
	}
	eff := contract.ProjectEffectiveFields(ir, env, nil, 0)
	return map[string]any{"api": meta, "params": ir.Params, "fields": publicFields(eff), "explicitFields": eff.ExplicitFields, "sideEffect": ir.SideEffect}
}

type catalogField struct {
	Name        string                   `json:"name"`
	Type        string                   `json:"type"`
	Permission  contract.FieldPermission `json:"permission"`
	Mask        string                   `json:"mask,omitempty"`
	MaskExample string                   `json:"maskExample,omitempty"`
}

func publicFields(eff contract.EffectiveContract) []catalogField {
	fields := make([]catalogField, 0, len(eff.EffectiveFields))
	for _, f := range eff.EffectiveFields {
		field := catalogField{Name: f.Name, Type: f.Type, Permission: f.Permission}
		if f.Permission == contract.FieldMasked {
			field.Mask, field.MaskExample = guardrails.PreviewFieldMask(f)
		}
		fields = append(fields, field)
	}
	return fields
}

// catalogVersions returns only published records. Version browsing uses the
// same public projection as the active catalog, including for author accounts.
func (h *Handler) catalogVersion(r *http.Request) (*store.ReleaseRecord, error) {
	q := r.URL.Query()
	n, err := strconv.Atoi(q.Get("version"))
	if err != nil || n <= 0 || strings.TrimSpace(q.Get("apiId")) == "" || !environment.Valid(q.Get("env")) {
		return nil, berr.New(berr.CodeValidationFailed, "A valid apiId, env and positive version are required")
	}
	rel, err := h.store.GetReleaseVersion(r.Context(), q.Get("apiId"), q.Get("env"), n)
	if err == nil && rel == nil {
		return nil, berr.New(berr.CodeNotFound, "Published version not found")
	}
	return rel, err
}

func (h *Handler) handleCatalogReleases(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if !q.Has("version") {
		if strings.TrimSpace(q.Get("apiId")) == "" || !environment.Valid(q.Get("env")) {
			httpx.WriteError(w, r, berr.New(berr.CodeValidationFailed, "apiId and env are required"))
			return
		}
		rels, err := h.store.ListReleases(r.Context(), q.Get("apiId"), q.Get("env"))
		versions := make([]int, 0, len(rels))
		for _, rel := range rels {
			versions = append(versions, rel.ReleaseNo)
		}
		writeRes(w, r, map[string]any{"versions": versions}, err)
		return
	}
	rel, err := h.catalogVersion(r)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	_, ir, err := contract.CompileStored(rel.APIID, rel.DefinitionJSON)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"id": rel.APIID, "name": ir.Name, "environment": rel.Environment,
		"releaseNo": rel.ReleaseNo, "contract": publishedContract(ir, rel.Environment)})
}

func (h *Handler) handleCatalogFieldScope(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	apiID, env := strings.TrimSpace(q.Get("apiId")), environment.Normalize(q.Get("env"))
	if apiID == "" || env == "" {
		httpx.WriteError(w, r, berr.New(berr.CodeValidationFailed, "apiId and env are required"))
		return
	}
	rel, err := h.store.GetActiveRelease(r.Context(), apiID, env)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if rel == nil {
		httpx.WriteError(w, r, berr.New(berr.CodeNotFound, "No active release in this environment"))
		return
	}
	_, ir, err := contract.CompileStored(apiID, rel.DefinitionJSON)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	eff := contract.ProjectEffectiveFields(ir, env, q["field"], 0)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"fields": publicFields(eff), "explicitFields": eff.ExplicitFields, "releaseNo": rel.ReleaseNo})
}

func redactReleaseDefinitions(rels []store.ReleaseRecord) []store.ReleaseRecord {
	for i := range rels {
		rels[i].DefinitionJSON = nil
	}
	return rels
}

func redactCandidateDefinitions(cands []store.CandidateRecord) []store.CandidateRecord {
	for i := range cands {
		cands[i].DefinitionJSON = nil
		cands[i].AcceptanceCases = ""
	}
	return cands
}

func (h *Handler) handleGetAPI(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
	id := chi.URLParam(r, "id")
	apiRec, err := h.store.GetAPI(r.Context(), id)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if apiRec == nil {
		httpx.WriteError(w, r, berr.New(berr.CodeNotFound, fmt.Sprintf("API %q not found", id)))
		return
	}
	lock, err := h.store.GetEditLock(r.Context(), id)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	rels, err := h.store.ListReleases(r.Context(), id, r.URL.Query().Get("env"))
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if rels == nil {
		rels = []store.ReleaseRecord{}
	}
	cands, err := h.store.ListCandidates(r.Context(), id)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if !h.canInspectDefinitions(r.Context(), actor) {
		apiRec.DraftDefinitionJSON, apiRec.DraftUpdatedBy, apiRec.DraftUpdatedAt = nil, "", nil
		apiRec.AcceptanceCases = ""
		rels = redactReleaseDefinitions(rels)
		cands = redactCandidateDefinitions(cands)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"api": apiRec, "lock": lock, "releases": rels, "candidates": cands})
}
