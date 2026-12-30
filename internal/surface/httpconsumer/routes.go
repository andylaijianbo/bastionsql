package httpconsumer

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
	"github.com/go-chi/chi/v5"
)

type Handler struct {
	execSvc        *engine.ExecutionService
	serverURL      string
	publicAudience string
	trustProxy     bool
}

func (h *Handler) SetTrustProxy(trust bool) { h.trustProxy = trust }

// SetPublicAudienceURL sets the configured external HTTP /svc/* OAuth resource
// origin accepted for OAuth token audience checks (BASTION_DATA_PLANE_URL).
func (h *Handler) SetPublicAudienceURL(u string) {
	h.publicAudience = strings.TrimRight(strings.TrimSpace(u), "/")
}

func NewHandler(execSvc *engine.ExecutionService, dataPlaneURL string) *Handler {
	return &Handler{execSvc: execSvc, serverURL: strings.TrimRight(strings.TrimSpace(dataPlaneURL), "/")}
}

func (h *Handler) Mount(r chi.Router) {
	r.Get("/svc/_catalog", h.handleCatalog)
	r.Get("/svc/_openapi", h.handleOpenAPI)
	r.HandleFunc("/svc/*", h.handleInvoke)
}

// Discovery and OpenAPI must project current grants on every request.
// Routes and bindings are cached independently of the request origin.
func (h *Handler) discover(r *http.Request, env string) (string, []contract.EffectiveContract, []string, error) {
	cons, scopes, err := h.execSvc.AuthorizeConsumerForResource(r.Context(), httpx.ExtractBearerToken(r), httpx.ExtractClientIP(r, h.trustProxy), httpx.HTTPResourceAudiences(r, h.trustProxy, h.publicAudience))
	if err != nil {
		return "", nil, nil, err
	}
	contracts, err := h.execSvc.Catalog().VisibleContracts(r.Context(), cons.ID, env)
	if err != nil {
		return cons.ID, nil, scopes, err
	}
	filtered := contracts[:0]
	for _, c := range contracts {
		if engine.ScopeAllows(scopes, c.IR.APIID, c.Environment, c.IR.SideEffect) {
			filtered = append(filtered, c)
		}
	}
	return cons.ID, filtered, scopes, nil
}

func (h *Handler) handleCatalog(w http.ResponseWriter, r *http.Request) {
	id, contracts, _, err := h.discover(r, r.URL.Query().Get("env"))
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	items := make([]map[string]any, 0, len(contracts))
	for _, c := range contracts {
		items = append(items, map[string]any{
			"apiId": c.IR.APIID, "toolName": c.IR.ToolName, "name": c.IR.Name, "description": c.IR.Desc,
			"kind": c.IR.Kind, "sideEffect": c.IR.SideEffect, "method": c.IR.Method, "path": c.IR.Path,
			"environment": c.Environment, "toolset": c.IR.Toolset,
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"consumerId": id, "apis": items})
}

func (h *Handler) handleOpenAPI(w http.ResponseWriter, r *http.Request) {
	env := r.URL.Query().Get("env")
	if !environment.Valid(env) {
		env = environment.Prod
	}
	_, contracts, _, err := h.discover(r, env)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	baseURL := h.serverURL
	if baseURL == "" {
		baseURL = httpx.RequestOrigin(r, h.trustProxy)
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

func (h *Handler) handleInvoke(w http.ResponseWriter, r *http.Request) {
	token, subPath := httpx.ExtractBearerToken(r), text.FirstNonEmpty(strings.TrimPrefix(r.URL.Path, "/svc"), "/")
	clientIP := httpx.ExtractClientIP(r, h.trustProxy)
	cons, scopes, err := h.execSvc.AuthorizeConsumerForResource(r.Context(), token, clientIP, httpx.HTTPResourceAudiences(r, h.trustProxy, h.publicAudience))
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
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
	if route == nil && method == http.MethodHead {
		// HEAD is served by the GET route; the response path omits the body.
		route, pathParams, err = h.execSvc.Catalog().MatchRoute(r.Context(), http.MethodGet, apiPath, env)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
	}
	if route == nil {
		allowed, aErr := h.execSvc.Catalog().AllowedMethods(r.Context(), apiPath, env)
		if aErr != nil {
			httpx.WriteError(w, r, aErr)
			return
		}
		if len(allowed) > 0 {
			w.Header().Set("Allow", strings.Join(allowed, ", "))
			httpx.WriteError(w, r, berr.New(berr.CodeMethodNotAllowed,
				fmt.Sprintf("Method %s is not allowed for %s (%s); allowed: %s", method, apiPath, env, strings.Join(allowed, ", ")),
				map[string]any{"allowedMethods": allowed}))
			return
		}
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
		ConsumerOverride: cons, APIID: route.APIID, Environment: env, Channel: store.ChannelHTTP,
		ExpectedRelease: r.Header.Get("X-Bastion-Expected-Release"), ExpectedConsumer: r.Header.Get("X-Bastion-Expected-Consumer"),
		CompiledRouteOverride: route, Params: inputParams, Scopes: scopes,
		RequestedFields: requestedFields, DelegatedUserToken: r.Header.Get("X-Delegated-User-Token"),
		IdempotencyKey: r.Header.Get(contract.HeaderIdempotencyKey), ApprovalTicketID: r.Header.Get(contract.HeaderApprovalTicket),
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
		if method == http.MethodHead {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			return
		}
		if payload, mErr := json.Marshal(resp); mErr == nil {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(payload)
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
		if len(bytes.TrimSpace(body)) > 0 {
			var bodyMap map[string]any
			// UseNumber preserves integer literals >2^53 (e.g. snowflake IDs)
			// instead of silently rounding through float64.
			dec := json.NewDecoder(bytes.NewReader(body))
			dec.UseNumber()
			if dec.Decode(&bodyMap) != nil {
				return nil, berr.New(berr.CodeValidationFailed, "Request JSON body must be a JSON object")
			}
			var extra any
			if dec.Decode(&extra) != io.EOF {
				return nil, berr.New(berr.CodeValidationFailed, "Request JSON body must be a single JSON object")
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
