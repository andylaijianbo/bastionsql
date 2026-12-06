package httpconsumer

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/observability"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/go-chi/chi/v5"
)

type compiledRoute struct {
	APIID   string
	Env     string
	Method  string
	Path    string
	IR      *contract.CapabilityIR
	Release store.ReleaseRecord
}

type routeTable struct {
	exact map[string]compiledRoute // key: env + ":" + method + ":" + path
	all   []compiledRoute
}

// Handler serves Data Plane consumer endpoints (/svc/*, /svc/_catalog, /svc/_openapi)
// with an O(1) compiled route cache invalidated by EventBus domain events.
type Handler struct {
	store     store.Store
	execSvc   *engine.ExecutionService
	serverURL string
	routes    atomic.Pointer[routeTable]
}

func NewHandler(ctx context.Context, st store.Store, execSvc *engine.ExecutionService, serverURL string) (*Handler, error) {
	h := &Handler{
		store:     st,
		execSvc:   execSvc,
		serverURL: strings.TrimRight(serverURL, "/"),
	}
	if err := h.ReloadRoutes(ctx); err != nil {
		return nil, err
	}
	if bus := st.EventBus(); bus != nil {
		if ch, err := bus.Subscribe(ctx); err == nil {
			go func() {
				for ev := range ch {
					switch ev.Type {
					case "release.activated", "release.rolled_back", "binding.changed", "binding.updated", "credential.revoked", "tools.changed", "snapshot.imported":
						_ = h.ReloadRoutes(context.Background())
					}
				}
			}()
		}
	}
	return h, nil
}

// ReloadRoutes compiles all active releases into an immutable O(1) route lookup table.
func (h *Handler) ReloadRoutes(ctx context.Context) error {
	releases, err := h.store.ListActiveReleases(ctx)
	if err != nil {
		return err
	}
	tbl := &routeTable{
		exact: make(map[string]compiledRoute, len(releases)),
		all:   make([]compiledRoute, 0, len(releases)),
	}
	for _, rel := range releases {
		var def contract.APIDefinition
		if err := json.Unmarshal(rel.DefinitionJSON, &def); err != nil {
			continue
		}
		ir, err := contract.CompileCapabilityIR(rel.APIID, def)
		if err != nil {
			continue
		}
		env := rel.Environment
		if env == "" {
			env = "prod"
		}
		cr := compiledRoute{
			APIID:   rel.APIID,
			Env:     env,
			Method:  strings.ToUpper(ir.Method),
			Path:    ir.Path,
			IR:      ir,
			Release: rel,
		}
		key := env + ":" + cr.Method + ":" + cr.Path
		tbl.exact[key] = cr
		tbl.all = append(tbl.all, cr)
	}
	h.routes.Store(tbl)
	return nil
}

// Mount attaches /svc/_catalog, /svc/_openapi, and /svc/* onto r.
func (h *Handler) Mount(r chi.Router) {
	r.Get("/svc/_catalog", h.handleCatalog)
	r.Get("/svc/_openapi", h.handleOpenAPI)
	r.HandleFunc("/svc/*", h.handleInvoke)
}

func (h *Handler) handleCatalog(w http.ResponseWriter, r *http.Request) {
	consumer, err := h.authenticateRequest(r)
	if err != nil {
		writeError(w, r, err)
		return
	}
	contracts, err := h.consumerContracts(r.Context(), consumer.ID, r.URL.Query().Get("env"))
	if err != nil {
		writeError(w, r, err)
		return
	}

	items := make([]map[string]any, 0, len(contracts))
	for _, c := range contracts {
		items = append(items, map[string]any{
			"apiId":       c.IR.APIID,
			"toolName":    c.IR.ToolName,
			"name":        c.IR.Name,
			"description": c.IR.Desc,
			"kind":        c.IR.Kind,
			"sideEffect":  c.IR.SideEffect,
			"method":      c.IR.Method,
			"path":        c.IR.Path,
			"environment": c.Environment,
			"toolset":     c.IR.Toolset,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"consumerId": consumer.ID,
		"apis":       items,
	})
}

func (h *Handler) handleOpenAPI(w http.ResponseWriter, r *http.Request) {
	consumer, err := h.authenticateRequest(r)
	if err != nil {
		writeError(w, r, err)
		return
	}
	contracts, err := h.consumerContracts(r.Context(), consumer.ID, r.URL.Query().Get("env"))
	if err != nil {
		writeError(w, r, err)
		return
	}
	baseURL := h.serverURL
	if baseURL == "" {
		scheme := "http"
		if r.TLS != nil {
			scheme = "https"
		}
		baseURL = scheme + "://" + r.Host
	}
	raw, err := contract.BuildConsumerOpenAPI(baseURL, contracts)
	if err != nil {
		writeError(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}

func (h *Handler) handleInvoke(w http.ResponseWriter, r *http.Request) {
	token := extractBearer(r)
	subPath := strings.TrimPrefix(r.URL.Path, "/svc")
	if subPath == "" {
		subPath = "/"
	}

	env := "prod"
	apiPath := subPath
	for _, candidateEnv := range []string{"dev", "test", "prod"} {
		prefix := "/" + candidateEnv
		if subPath == prefix || strings.HasPrefix(subPath, prefix+"/") {
			env = candidateEnv
			apiPath = strings.TrimPrefix(subPath, prefix)
			if apiPath == "" {
				apiPath = "/"
			}
			break
		}
	}

	tbl := h.routes.Load()
	if tbl == nil {
		writeError(w, r, berr.New(berr.CodeNotFound, "No routes loaded"))
		return
	}

	method := strings.ToUpper(r.Method)
	route, ok := tbl.exact[env+":"+method+":"+apiPath]
	var pathParams map[string]any
	if !ok {
		route, pathParams, ok = matchParameterizedRoute(tbl.all, env, method, apiPath)
	}
	if !ok {
		writeError(w, r, berr.New(berr.CodeNotFound, fmt.Sprintf("No active API route for %s %s (%s)", method, apiPath, env)))
		return
	}

	inputParams, err := extractRequestParams(r, pathParams)
	if err != nil {
		writeError(w, r, err)
		return
	}

	var requestedFields []string
	if rawFields := strings.TrimSpace(r.URL.Query().Get("fields")); rawFields != "" {
		for _, part := range strings.Split(rawFields, ",") {
			if f := strings.TrimSpace(part); f != "" {
				requestedFields = append(requestedFields, f)
			}
		}
	}

	pageSize, _ := strconv.Atoi(r.URL.Query().Get("pageSize"))
	maxRespBytes, _ := strconv.Atoi(r.URL.Query().Get("maxResponseBytes"))
	mode := strings.TrimSpace(r.URL.Query().Get("mode"))
	if mode == "" {
		if m, ok := inputParams["mode"].(string); ok {
			mode = m
		}
	}

	resp, err := h.execSvc.ExecuteConsume(r.Context(), engine.ConsumeRequest{
		CredentialToken:    token,
		ReleaseOverride:    &route.Release,
		APIID:              route.APIID,
		Environment:        env,
		Channel:            "http",
		Params:             inputParams,
		RequestedFields:    requestedFields,
		DelegatedUserToken: r.Header.Get("X-Delegated-User-Token"),
		IdempotencyKey:     r.Header.Get("Idempotency-Key"),
		ApprovalTicketID:   r.Header.Get("X-Approval-Ticket"),
		AgentSessionID:     r.Header.Get("X-Agent-Session-Id"),
		Cursor:             r.URL.Query().Get("cursor"),
		PageSize:           pageSize,
		MaxResponseBytes:   maxRespBytes,
		Mode:               mode,
	})
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (h *Handler) authenticateRequest(r *http.Request) (*store.ConsumerRecord, error) {
	return h.execSvc.AuthenticateConsumer(r.Context(), extractBearer(r))
}

func (h *Handler) consumerContracts(ctx context.Context, consumerID, envFilter string) ([]contract.EffectiveContract, error) {
	bindings, err := h.store.ListBindings(ctx, store.BindingFilter{
		ConsumerID:  consumerID,
		Environment: envFilter,
	})
	if err != nil {
		return nil, err
	}
	tbl := h.routes.Load()
	var out []contract.EffectiveContract
	for _, b := range bindings {
		if b.RevokedAt != nil {
			continue
		}
		var route compiledRoute
		found := false
		if tbl != nil {
			for _, cr := range tbl.all {
				if cr.APIID == b.APIID && cr.Env == b.Environment {
					route = cr
					found = true
					break
				}
			}
		}
		if !found {
			continue
		}
		out = append(out, contract.ProjectEffectiveFields(route.IR, b.Environment, b.AllowedFields, b.RateLimitPerMin))
	}
	return out, nil
}

func extractRequestParams(r *http.Request, pathParams map[string]any) (map[string]any, error) {
	out := make(map[string]any)
	for k, v := range r.URL.Query() {
		if k == "fields" || k == "cursor" || k == "pageSize" || k == "maxResponseBytes" || k == "mode" {
			continue
		}
		if len(v) > 0 {
			out[k] = v[0]
		}
	}
	if r.Body != nil && r.Method != http.MethodGet && r.Method != http.MethodHead {
		bodyBytes, err := io.ReadAll(io.LimitReader(r.Body, 1024*1024))
		if err != nil {
			return nil, berr.New(berr.CodeValidationFailed, "Failed to read request body")
		}
		if len(strings.TrimSpace(string(bodyBytes))) > 0 {
			var bodyMap map[string]any
			if err := json.Unmarshal(bodyBytes, &bodyMap); err != nil {
				return nil, berr.New(berr.CodeValidationFailed, "Request body must be a JSON object")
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

func matchParameterizedRoute(routes []compiledRoute, env, method, actualPath string) (compiledRoute, map[string]any, bool) {
	actualSegs := splitPath(actualPath)
	for _, rt := range routes {
		if rt.Env != env || rt.Method != method {
			continue
		}
		tmplSegs := splitPath(rt.Path)
		if len(tmplSegs) != len(actualSegs) {
			continue
		}
		params := make(map[string]any)
		matched := true
		for i, seg := range tmplSegs {
			if strings.HasPrefix(seg, "{") && strings.HasSuffix(seg, "}") && len(seg) > 2 {
				params[seg[1:len(seg)-1]] = actualSegs[i]
			} else if strings.HasPrefix(seg, ":") && len(seg) > 1 {
				params[seg[1:]] = actualSegs[i]
			} else if seg != actualSegs[i] {
				matched = false
				break
			}
		}
		if matched {
			return rt, params, true
		}
	}
	return compiledRoute{}, nil, false
}

func splitPath(p string) []string {
	trimmed := strings.Trim(p, "/")
	if trimmed == "" {
		return nil
	}
	return strings.Split(trimmed, "/")
}

func extractBearer(r *http.Request) string {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		return strings.TrimSpace(auth[7:])
	}
	return ""
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, r *http.Request, err error) {
	traceID := observability.FromContext(r.Context()).TraceID
	if be, ok := berr.AsBastionError(err); ok {
		if be.TraceID == "" {
			be.TraceID = traceID
		}
		writeJSON(w, be.HTTPStatus, map[string]any{
			"code":  be.Code,
			"error": be,
		})
		return
	}
	writeJSON(w, http.StatusInternalServerError, map[string]any{
		"code": berr.CodeExecutionFailed,
		"error": map[string]any{
			"code":    berr.CodeExecutionFailed,
			"message": err.Error(),
			"traceId": traceID,
		},
	})
}
