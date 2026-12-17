package httpcontrol

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/surface/httpx"
)

// A mock is a catalog projection. It never authenticates a data-plane consumer,
// executes a capability, consumes quota, or loads a datasource connection.
func (h *Handler) handleCatalogMock(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	apiID, env, scenario := q.Get("apiId"), environment.Normalize(q.Get("env")), q.Get("scenario")
	if apiID == "" || !environment.Valid(env) || (scenario != "normal" && scenario != "empty" && scenario != "quota") {
		httpx.WriteError(w, r, berr.New(berr.CodeValidationFailed, "apiId, env and scenario (normal, empty, quota) are required"))
		return
	}
	var rel *store.ReleaseRecord
	var err error
	if q.Has("version") {
		rel, err = h.catalogVersion(r)
	} else {
		rel, err = h.store.GetActiveRelease(r.Context(), apiID, env)
	}
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if rel == nil {
		httpx.WriteError(w, r, berr.New(berr.CodeNotFound, "Published release not found"))
		return
	}
	var def contract.APIDefinition
	if err := json.Unmarshal(rel.DefinitionJSON, &def); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	ir, err := contract.CompileCapabilityIR(apiID, def)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Bastion-Mock", "true")
	meta := map[string]any{"mock": true, "api": apiID, "environment": env, "release": rel.ReleaseNo}
	if scenario == "quota" {
		httpx.WriteJSON(w, http.StatusTooManyRequests, map[string]any{"meta": meta, "error": berr.New(berr.CodeRateLimited, "Mock quota exhausted")})
		return
	}
	rows := []map[string]any{}
	if scenario == "normal" {
		row := map[string]any{}
		for _, f := range publicFields(contract.ProjectEffectiveFields(ir, env, nil, 0)) {
			if f.Permission == contract.FieldMasked {
				row[f.Name] = f.MaskExample
			} else {
				row[f.Name] = syntheticValue(f.Type)
			}
		}
		rows = append(rows, row)
	}
	meta["rowCount"] = len(rows)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"data": rows, "meta": meta})
}

func syntheticValue(fieldType string) any {
	t := strings.ToUpper(fieldType)
	switch {
	case strings.Contains(t, "INT"):
		return 1
	case strings.Contains(t, "NUM") || strings.Contains(t, "DECIMAL") || strings.Contains(t, "FLOAT") || strings.Contains(t, "DOUBLE") || t == "REAL":
		return 1.25
	case strings.Contains(t, "BOOL"):
		return true
	case strings.Contains(t, "TIMESTAMP") || t == "DATETIME":
		return "2000-01-01T00:00:00Z"
	case t == "DATE":
		return "2000-01-01"
	case t == "UUID":
		return "00000000-0000-4000-8000-000000000001"
	case t == "JSON" || t == "JSONB":
		return map[string]any{}
	default:
		return "sample"
	}
}
