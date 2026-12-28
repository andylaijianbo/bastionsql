package httpcontrol

import (
	"encoding/csv"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/internal/governance"
	"github.com/andylaijianbo/bastionsql/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/go-chi/chi/v5"
)

func (h *Handler) mountWorkbench(api chi.Router) {
	api.Get("/release-batches", h.requireAnyPerm("Release author or reviewer permission required", func(w http.ResponseWriter, r *http.Request) {
		items, err := h.gov.ReleaseBatches(r.Context(), "")
		writeRes(w, r, map[string]any{"items": items}, err)
	}, rbac.PermAPIPropose, rbac.PermAPIApprove, rbac.PermAPIActivate))
	api.Post("/release-batches", jsonPermEP(h, rbac.PermAPIPropose, "api:propose permission required", 0, func(r *http.Request, a *store.AccountRecord, b governance.BatchPromotionRequest) (any, error) {
		return h.gov.CreateBatch(r.Context(), a, b)
	}))
	api.Post("/release-batches/{id}/activate", jsonPermEP(h, rbac.PermAPIActivate, "api:activate permission required", -1, func(r *http.Request, a *store.AccountRecord, _ struct{}) (any, error) {
		return h.gov.ActivateBatch(r.Context(), a, chi.URLParam(r, "id"))
	}))
	api.Get("/datasources/{id}/downstream", h.requireAnyPerm("Schema inspection permission required", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		items, err := h.gov.DownstreamAPIs(r.Context(), chi.URLParam(r, "id"), q.Get("schema"), q.Get("table"), q.Get("column"))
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
		if err := h.flushInvocations(r); err != nil {
			writeRes(w, r, nil, err)
			return
		}
		now := time.Now().UTC()
		start := now.Truncate(24*time.Hour).AddDate(0, 0, 1-days)
		out, err := h.store.InvocationTrends(r.Context(), start, now, env, q.Get("apiId"), q.Get("consumerId"))
		writeRes(w, r, out, err)
	}, rbac.PermAPIApprove, rbac.PermIAMManage, rbac.PermAPIEdit))
	api.Get("/usage/consumers", h.requireAnyPerm("Usage read permission required", func(w http.ResponseWriter, r *http.Request) {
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
		if err := h.flushInvocations(r); err != nil {
			writeRes(w, r, nil, err)
			return
		}
		now := time.Now().UTC()
		start := now.Truncate(24*time.Hour).AddDate(0, 0, 1-days)
		prevStart := start.Add(-now.Sub(start))
		items, err := h.store.ConsumerUsage(r.Context(), start, now, env)
		if err != nil {
			writeRes(w, r, nil, err)
			return
		}
		isCSV := q.Get("format") == "csv"
		var previous []store.ConsumerUsageRow
		if !isCSV {
			previous, err = h.store.ConsumerUsage(r.Context(), prevStart, start, env)
			if err != nil {
				writeRes(w, r, nil, err)
				return
			}
		}
		apps, err := h.store.ListConsumers(r.Context())
		if err != nil {
			writeRes(w, r, nil, err)
			return
		}
		names := make(map[string][2]string, len(apps))
		for _, a := range apps {
			names[a.ID] = [2]string{a.Name, a.Team}
		}
		out := make([]usageItem, 0, len(items))
		for _, it := range items {
			meta := names[it.ConsumerID]
			out = append(out, usageItem{ConsumerUsageRow: it, ConsumerName: meta[0], Team: meta[1]})
		}
		if isCSV {
			writeUsageCSV(w, env, days, out)
			return
		}
		writeRes(w, r, map[string]any{
			"environment": env, "days": days, "from": start, "to": now,
			"items": out, "anomalies": governance.DetectUsageAnomalies(items, previous),
		}, nil)
	}, rbac.PermAPIApprove, rbac.PermIAMManage, rbac.PermAPIEdit))
}

type usageItem struct {
	store.ConsumerUsageRow
	ConsumerName string `json:"consumerName,omitempty"`
	Team         string `json:"team,omitempty"`
}

func writeUsageCSV(w http.ResponseWriter, env string, days int, items []usageItem) {
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=bastionsql-usage-%s-%dd.csv", env, days))
	cw := csv.NewWriter(w)
	_ = cw.Write([]string{"consumerId", "consumerName", "team", "requests", "allowed", "denied", "errors", "errorRate", "p95Ms", "rows", "bytes", "agentCalls", "httpCalls", "mcpCalls", "denialReasons", "lastSeen"})
	for _, it := range items {
		p95 := ""
		if it.P95Ms != nil {
			p95 = strconv.Itoa(*it.P95Ms)
		}
		lastSeen := ""
		if it.LastSeen != nil {
			lastSeen = it.LastSeen.UTC().Format(time.RFC3339)
		}
		reasons := make([]string, 0, len(it.Denials))
		for reason, count := range it.Denials {
			reasons = append(reasons, fmt.Sprintf("%s:%d", reason, count))
		}
		sort.Strings(reasons)
		_ = cw.Write([]string{
			it.ConsumerID, it.ConsumerName, it.Team, strconv.FormatInt(it.Requests, 10),
			strconv.FormatInt(it.Allowed, 10), strconv.FormatInt(it.Denied, 10), strconv.FormatInt(it.Errors, 10),
			strconv.FormatFloat(it.ErrorRate, 'f', 4, 64), p95, strconv.FormatInt(it.Rows, 10),
			strconv.FormatInt(it.Bytes, 10), strconv.FormatInt(it.AgentCalls, 10),
			strconv.FormatInt(it.Channels["http"], 10), strconv.FormatInt(it.Channels["mcp"], 10),
			strings.Join(reasons, ";"), lastSeen,
		})
	}
	cw.Flush()
}
