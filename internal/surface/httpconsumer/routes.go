package httpconsumer

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine"
	"github.com/bastionsql/bastionsql/internal/engine/guardrails"
	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/surface/httpx"
	"github.com/go-chi/chi/v5"
)

type Handler struct {
	store      store.Store
	execSvc    *engine.ExecutionService
	serverURL  string
	trustProxy bool
}

func (h *Handler) SetTrustProxy(trust bool) { h.trustProxy = trust }

func NewHandler(ctx context.Context, st store.Store, execSvc *engine.ExecutionService, dataPlaneURL string) (*Handler, error) {
	h := &Handler{store: st, execSvc: execSvc, serverURL: strings.TrimRight(strings.TrimSpace(dataPlaneURL), "/")}
	if ctx != nil && execSvc != nil && execSvc.Catalog() != nil {
		if _, err := execSvc.Catalog().Routes(ctx, ""); err != nil {
			return nil, err
		}
	}
	return h, nil
}

func (h *Handler) ReloadRoutes(ctx context.Context) error {
	h.execSvc.InvalidateCatalog()
	_, err := h.execSvc.Catalog().Routes(ctx, "")
	return err
}

func (h *Handler) Mount(r chi.Router) {
	r.Get("/svc/_catalog", h.handleCatalog)
	r.Get("/svc/_openapi", h.handleOpenAPI)
	r.HandleFunc("/svc/*", h.handleInvoke)
}

func (h *Handler) handleCatalog(w http.ResponseWriter, r *http.Request) {
	cons, err := h.execSvc.AuthenticateConsumer(r.Context(), httpx.ExtractBearerToken(r))
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if err := guardrails.CheckCIDRAllowlist(guardrails.ExtractClientIP(r, h.trustProxy), cons.AllowedCIDRs); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	routes, err := h.execSvc.Catalog().Routes(r.Context(), strings.TrimSpace(r.URL.Query().Get("env")))
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	contracts := h.filterBoundContracts(r.Context(), cons.ID, routes)
	items := make([]map[string]any, 0, len(contracts))
	for _, c := range contracts {
		items = append(items, map[string]any{
			"apiId": c.IR.APIID, "toolName": c.IR.ToolName, "name": c.IR.Name, "description": c.IR.Desc,
			"kind": c.IR.Kind, "sideEffect": c.IR.SideEffect, "method": c.IR.Method, "path": c.IR.Path,
			"environment": c.Environment, "toolset": c.IR.Toolset,
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"consumerId": cons.ID, "apis": items})
}

func (h *Handler) handleOpenAPI(w http.ResponseWriter, r *http.Request) {
	cons, err := h.execSvc.AuthenticateConsumer(r.Context(), httpx.ExtractBearerToken(r))
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if err := guardrails.CheckCIDRAllowlist(guardrails.ExtractClientIP(r, h.trustProxy), cons.AllowedCIDRs); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	baseURL := h.serverURL
	if baseURL == "" {
		scheme := "http"
		if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
			scheme = "https"
		}
		baseURL = scheme + "://" + r.Host
	}
	raw, err := h.execSvc.Catalog().GetOrBuildOpenAPI(r.Context(), strings.TrimSpace(r.URL.Query().Get("env")), cons.ID, func(routes []*engine.CompiledRoute) ([]byte, error) {
		return contract.BuildConsumerOpenAPI(baseURL, h.filterBoundContracts(r.Context(), cons.ID, routes))
	})
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}

func (h *Handler) handleInvoke(w http.ResponseWriter, r *http.Request) {
	token, subPath := httpx.ExtractBearerToken(r), text.FirstNonEmpty(strings.TrimPrefix(r.URL.Path, "/svc"), "/")
	cons, err := h.execSvc.AuthenticateConsumer(r.Context(), token)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	clientIP := guardrails.ExtractClientIP(r, h.trustProxy)
	q := r.URL.Query()
	env, apiPath := environment.Default(q.Get("env")), subPath
	for _, ce := range []string{environment.Dev, environment.Test, environment.Prod} {
		if prefix := "/" + ce; subPath == prefix || strings.HasPrefix(subPath, prefix+"/") {
			env, apiPath = ce, text.FirstNonEmpty(strings.TrimPrefix(subPath, prefix), "/")
			break
		}
	}
	method := strings.ToUpper(r.Method)
	route, pathParams, err := h.execSvc.Catalog().MatchRoute(r.Context(), method, apiPath, env)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if route == nil {
		httpx.WriteError(w, r, berr.New(berr.CodeNotFound, fmt.Sprintf("No active API route for %s %s (%s)", method, apiPath, env)))
		return
	}
	inputParams, err := extractRequestParams(w, r, q, pathParams)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	requestedFields := text.SplitCSV(q.Get("fields"))
	pageSize, _ := strconv.Atoi(q.Get("pageSize"))
	maxRespBytes, _ := strconv.Atoi(q.Get("maxResponseBytes"))
	mode := strings.TrimSpace(q.Get("mode"))
	if mode == "" {
		mode, _ = inputParams["mode"].(string)
	}
	resp, err := h.execSvc.ExecuteConsume(r.Context(), engine.ConsumeRequest{
		CredentialToken: token, ConsumerOverride: cons, APIID: route.APIID, Environment: env, Channel: store.ChannelHTTP,
		ExpectedRelease: r.Header.Get("X-Bastion-Expected-Release"), ExpectedConsumer: r.Header.Get("X-Bastion-Expected-Consumer"),
		CompiledRouteOverride: route, Params: inputParams,
		RequestedFields: requestedFields, DelegatedUserToken: r.Header.Get("X-Delegated-User-Token"),
		IdempotencyKey: r.Header.Get("Idempotency-Key"), ApprovalTicketID: r.Header.Get("X-Approval-Ticket"),
		AgentSessionID: r.Header.Get("X-Agent-Session-Id"), ClientIP: clientIP,
		Cursor: q.Get("cursor"), PageSize: pageSize, MaxResponseBytes: maxRespBytes, Mode: mode,
	})
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if resp.Meta.TraceID != "" {
		w.Header().Set("X-Bastion-Trace-Id", resp.Meta.TraceID)
	}
	if resp.RateLimit != nil && resp.RateLimit.Limit > 0 {
		w.Header().Set("X-RateLimit-Limit", strconv.Itoa(resp.RateLimit.Limit))
		w.Header().Set("X-RateLimit-Remaining", strconv.Itoa(resp.RateLimit.Remaining))
		w.Header().Set("X-RateLimit-Reset", strconv.FormatInt(resp.RateLimit.ResetUnix, 10))
	}
	if resp.Deprecated {
		w.Header().Set("Deprecation", "true")
		if resp.SunsetAt != "" {
			w.Header().Set("Sunset", resp.SunsetAt)
		}
	}
	if resp.CacheStatus != "" {
		w.Header().Set("X-Cache", resp.CacheStatus)
		w.Header().Set("Age", strconv.Itoa(resp.CacheAgeSec))
		w.Header().Set("Cache-Control", fmt.Sprintf("private, max-age=%d", resp.CacheTTLSec))
	} else {
		w.Header().Set("Cache-Control", "no-store")
	}
	if method == http.MethodGet || method == http.MethodHead {
		if resp.ETag != "" {
			w.Header().Set("ETag", resp.ETag)
			if matchETag(r.Header.Get("If-None-Match"), resp.ETag) {
				w.WriteHeader(http.StatusNotModified)
				return
			}
		}
		if payload, mErr := json.Marshal(resp); mErr == nil {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			if method != http.MethodHead {
				_, _ = w.Write(payload)
			}
			return
		}
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

func matchETag(ifNoneMatch, etag string) bool {
	if strings.TrimSpace(ifNoneMatch) == "" {
		return false
	}
	for _, cand := range strings.Split(ifNoneMatch, ",") {
		c := strings.TrimSpace(cand)
		if c == "*" || c == etag || strings.TrimPrefix(c, "W/") == strings.TrimPrefix(etag, "W/") {
			return true
		}
	}
	return false
}

func (h *Handler) filterBoundContracts(ctx context.Context, consumerID string, routes []*engine.CompiledRoute) []contract.EffectiveContract {
	out := make([]contract.EffectiveContract, 0, len(routes))
	for _, rt := range routes {
		if rt.IR == nil {
			continue
		}
		if b, err := h.execSvc.Catalog().GetBindingCached(ctx, consumerID, rt.APIID, rt.Environment); err == nil && b.ActiveAt(time.Now()) {
			out = append(out, contract.ProjectEffectiveFields(rt.IR, rt.Environment, b.AllowedFields, b.RateLimitPerMin))
		}
	}
	return out
}

func extractRequestParams(w http.ResponseWriter, r *http.Request, q map[string][]string, pathParams map[string]string) (map[string]any, error) {
	out := make(map[string]any, len(pathParams)+4)
	for k, vals := range q {
		switch k {
		case "env", "fields", "pageSize", "cursor", "maxResponseBytes", "mode":
			continue
		}
		if len(vals) == 1 {
			out[k] = vals[0]
		} else if len(vals) > 1 {
			out[k] = vals
		}
	}
	if r.Body != nil && r.Method != http.MethodGet && r.Method != http.MethodHead {
		r.Body = http.MaxBytesReader(w, r.Body, httpx.DefaultMaxJSONBytes)
		body, err := io.ReadAll(r.Body)
		if err != nil {
			return nil, err
		}
		if len(strings.TrimSpace(string(body))) > 0 {
			var bodyMap map[string]any
			if json.Unmarshal(body, &bodyMap) != nil {
				return nil, berr.New(berr.CodeValidationFailed, "Request JSON body must be a JSON object")
			}
			for k, v := range bodyMap {
				out[k] = v
			}
		}
	}
	for k, v := range pathParams {
		out[k] = v
	}
	return out, nil
}
