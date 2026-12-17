package httpcontrol

import (
	"github.com/bastionsql/bastionsql/internal/governance"
	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/go-chi/chi/v5"
	"net/http"
	"strconv"
	"sync"
	"time"
)

var lineageAnalyzer = sync.OnceValues(func() (*sqlast.Analyzer, error) { return sqlast.NewAnalyzer(256, 2) })

func (h *Handler) mountWorkbench(api chi.Router) {
	api.Get("/release-batches", h.requireAnyPerm("Release author or reviewer permission required", func(w http.ResponseWriter, r *http.Request) {
		items, err := h.store.ReleaseBatches(r.Context(), "")
		writeRes(w, r, map[string]any{"items": items}, err)
	}, rbac.PermAPIPropose, rbac.PermAPIApprove, rbac.PermAPIActivate))
	api.Post("/release-batches", jsonPermEP(h, rbac.PermAPIPropose, "api:propose permission required", 0, func(r *http.Request, a *store.AccountRecord, b governance.BatchPromotionRequest) (any, error) {
		return h.gov.CreateBatch(r.Context(), a, b)
	}))
	api.Post("/release-batches/{id}/activate", jsonPermEP(h, rbac.PermAPIActivate, "api:activate permission required", -1, func(r *http.Request, a *store.AccountRecord, _ struct{}) (any, error) {
		return h.gov.ActivateBatch(r.Context(), a, chi.URLParam(r, "id"))
	}))
	api.Get("/datasources/{id}/downstream", h.requireAnyPerm("Schema inspection permission required", func(w http.ResponseWriter, r *http.Request) {
		analyzer, err := lineageAnalyzer()
		if err != nil {
			writeRes(w, r, nil, err)
			return
		}
		q := r.URL.Query()
		items, err := h.gov.DownstreamAPIs(r.Context(), analyzer, chi.URLParam(r, "id"), q.Get("schema"), q.Get("table"), q.Get("column"))
		writeRes(w, r, map[string]any{"items": items}, err)
	}, rbac.PermDatasourceManage, rbac.PermAPIEdit, rbac.PermAPIApprove))
	api.Get("/grant-reviews", h.requireAnyPerm("Grant review permission required", func(w http.ResponseWriter, r *http.Request) {
		items, err := h.gov.GrantAssessments(r.Context(), environment.Default(r.URL.Query().Get("env")))
		writeRes(w, r, map[string]any{"items": items}, err)
	}, rbac.PermConsumerManage, rbac.PermAPIApprove))
	api.Post("/grant-reviews", jsonPermEP(h, rbac.PermConsumerManage, "consumer:manage permission required", 0, func(r *http.Request, a *store.AccountRecord, b governance.GrantReviewRequest) (any, error) {
		err := h.gov.ReviewGrants(r.Context(), a, b)
		return map[string]any{"reviewed": len(b.Grants)}, err
	}))
	api.Get("/invocations/trends", h.requireAnyPerm("Invocation read permission required", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		env := environment.Default(q.Get("env"))
		days := 7
		if q.Has("days") {
			days, _ = strconv.Atoi(q.Get("days"))
		}
		if !environment.Valid(env) || (days != 7 && days != 30) {
			writeRes(w, r, nil, berr.New(berr.CodeValidationFailed, "Select a valid environment and a 7- or 30-day window"))
			return
		}
		if h.execSvc != nil {
			h.execSvc.FlushInvocations()
		}
		now := time.Now().UTC()
		start := now.Truncate(24*time.Hour).AddDate(0, 0, 1-days)
		out, err := h.store.InvocationTrends(r.Context(), start, now, env, q.Get("apiId"), q.Get("consumerId"))
		writeRes(w, r, out, err)
	}, rbac.PermAPIApprove, rbac.PermIAMManage, rbac.PermAPIEdit))
}
