package httpcontrol

import (
	"net/http"

	"github.com/andylaijianbo/bastionsql/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/andylaijianbo/bastionsql/internal/store/audit"
	"github.com/andylaijianbo/bastionsql/internal/surface/httpx"
)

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
		h.execSvc.Catalog().Invalidate()
	}
	audit.Record(r.Context(), h.store, audit.Event{ActorID: actor.ID, Action: "datasource.upserted", ResourceType: "datasource", ResourceID: id, Summary: "Datasource configuration updated"})
	rec, _, _ := h.store.GetDatasource(r.Context(), id)
	return rec, nil
}
