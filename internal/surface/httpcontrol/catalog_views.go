package httpcontrol

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/governance"
	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/ids"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
	"github.com/bastionsql/bastionsql/internal/surface/httpx"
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

func (h *Handler) handleListDatasources(w http.ResponseWriter, r *http.Request) {
	list, err := h.store.ListDatasources(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	items := make([]map[string]any, len(list))
	for i, d := range list {
		items[i] = map[string]any{"id": d.ID, "name": d.Name, "dialect": d.Dialect, "kind": d.Dialect, "environment": d.Environment, "status": d.Status, "ownerTeam": d.OwnerTeam, "hasSecret": true, "createdAt": d.CreatedAt, "updatedAt": d.UpdatedAt}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) upsertDatasource(r *http.Request, actor *store.AccountRecord, req struct{ ID, Name, Dialect, Kind, Environment, ConnectionString, DSN, BaseURL, Path, OwnerTeam string }) (any, error) {
	dialect := text.FirstNonEmpty(req.Dialect, req.Kind)
	if req.Name == "" || dialect == "" {
		return nil, berr.New(berr.CodeValidationFailed, "name and dialect/kind are required")
	}
	id := text.FirstNonEmpty(req.ID, ids.New("ds_", 6))
	if err := h.store.UpsertDatasource(r.Context(), store.DatasourceRecord{ID: id, Name: req.Name, Dialect: dialect, Environment: environment.Normalize(text.FirstNonEmpty(req.Environment, environment.Dev)), Status: "healthy", OwnerTeam: req.OwnerTeam},
		store.DatasourceConnection{ConnectionString: text.FirstNonEmpty(req.ConnectionString, req.DSN, req.BaseURL), RawPath: req.Path}); err != nil {
		return nil, err
	}
	if h.dsRegistry != nil {
		h.dsRegistry.Evict(id)
	}
	if h.execSvc != nil {
		h.execSvc.InvalidateCatalog()
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "datasource.upserted", ResourceType: "datasource", ResourceID: id, Summary: "Datasource configuration updated"})
	rec, _, _ := h.store.GetDatasource(r.Context(), id)
	return rec, nil
}

func (h *Handler) handleListAPIs(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
	inspect := h.canInspectDefinitions(r.Context(), actor)
	apis, err := h.store.ListAPIs(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	releases, err := h.store.ListActiveReleases(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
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
			if inspect {
				var def any
				_ = json.Unmarshal(rel.DefinitionJSON, &def)
				item["definition"] = def
			}
		}
		// The list must expose the same definition visibility as the detail
		// view: api:read alone may browse the catalog but not read SQL,
		// upstream headers, or authoring drafts.
		if inspect {
			if len(a.DraftDefinitionJSON) > 0 {
				var draft any
				_ = json.Unmarshal(a.DraftDefinitionJSON, &draft)
				item["draftDefinition"] = draft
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

func redactReleaseDefinitions(rels []store.ReleaseRecord) []store.ReleaseRecord {
	for i := range rels {
		rels[i].DefinitionJSON = nil
	}
	return rels
}

func redactCandidateDefinitions(cands []store.CandidateRecord) []store.CandidateRecord {
	for i := range cands {
		cands[i].DefinitionJSON = nil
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
	lock, _ := h.store.GetEditLock(r.Context(), id)
	rels, _ := h.store.ListReleases(r.Context(), id, r.URL.Query().Get("env"))
	cands, _ := h.store.ListCandidates(r.Context(), id)
	if !h.canInspectDefinitions(r.Context(), actor) {
		apiRec.DraftDefinitionJSON, apiRec.DraftUpdatedBy, apiRec.DraftUpdatedAt = nil, "", nil
		rels = redactReleaseDefinitions(rels)
		cands = redactCandidateDefinitions(cands)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"api": apiRec, "lock": lock, "releases": rels, "candidates": cands})
}

func (h *Handler) decideCandidate(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord, decision string) {
	var body struct {
		Comment string `json:"comment"`
	}
	if r.Body != nil {
		_ = httpx.DecodeJSON(w, r, httpx.DefaultMaxJSONBytes, &body)
	}
	cand, err := h.gov.ApproveCandidate(r.Context(), actor, governance.ViaHTTP, chi.URLParam(r, "id"), decision, body.Comment)
	writeRes(w, r, cand, err)
}

func (h *Handler) decideAccessRequest(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord, decision string) {
	var body struct {
		Comment string `json:"comment"`
	}
	if r.Body != nil {
		_ = httpx.DecodeJSON(w, r, httpx.DefaultMaxJSONBytes, &body)
	}
	req, binding, err := h.gov.ReviewAccessRequest(r.Context(), actor, governance.ViaHTTP, chi.URLParam(r, "id"), decision, body.Comment)
	if err == nil && binding != nil && h.execSvc != nil {
		h.execSvc.InvalidateCatalog()
	}
	writeRes(w, r, map[string]any{"request": req, "binding": binding}, err)
}

func (h *Handler) handleCatalogOpenAPI(w http.ResponseWriter, r *http.Request) {
	releases, err := h.store.ListActiveReleases(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	qAPI, qEnv := strings.TrimSpace(r.URL.Query().Get("apiId")), strings.TrimSpace(r.URL.Query().Get("env"))
	contracts := make([]contract.EffectiveContract, 0, len(releases))
	for _, rel := range releases {
		if (qAPI != "" && rel.APIID != qAPI) || (qEnv != "" && rel.Environment != qEnv) {
			continue
		}
		var def contract.APIDefinition
		if json.Unmarshal(rel.DefinitionJSON, &def) != nil {
			continue
		}
		ir, err := contract.CompileCapabilityIR(rel.APIID, def)
		if err != nil {
			continue
		}
		contracts = append(contracts, contract.ProjectEffectiveFields(ir, rel.Environment, nil, 120))
	}
	baseURL := ""
	if h.sysInfo != nil {
		baseURL = strings.TrimRight(strings.TrimSpace(h.sysInfo.DataPlaneURL()), "/")
	}
	if baseURL == "" {
		scheme := "http"
		if r.TLS != nil || (h.trustProxy && strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")) {
			scheme = "https"
		}
		baseURL = scheme + "://" + r.Host
	}
	raw, err := contract.BuildConsumerOpenAPI(baseURL, contracts)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}
