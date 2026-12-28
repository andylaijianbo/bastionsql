package mcpconsumer

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"

	"github.com/andylaijianbo/bastionsql/internal/contract"
	"github.com/andylaijianbo/bastionsql/internal/engine"
	"github.com/andylaijianbo/bastionsql/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/internal/observability"
	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/andylaijianbo/bastionsql/internal/surface/httpx"
	"github.com/andylaijianbo/bastionsql/internal/surface/mcptransport"
	"github.com/go-chi/chi/v5"
)

type Handler struct {
	execSvc    *engine.ExecutionService
	trustProxy bool
	version    string
	publicURL  string
}

func NewHandler(execSvc *engine.ExecutionService) *Handler {
	return &Handler{execSvc: execSvc}
}
func (h *Handler) SetTrustProxy(trust bool) { h.trustProxy = trust }

// SetPublicURL sets the externally visible data-plane base URL, accepted as an
// OAuth token audience in addition to the request origin.
func (h *Handler) SetPublicURL(u string) { h.publicURL = u }

func (h *Handler) audiences(r *http.Request) []string {
	return httpx.ResourceAudiences(r, h.trustProxy, h.publicURL)
}

// SetVersion sets the build version reported in initialize's serverInfo.
func (h *Handler) SetVersion(v string) { h.version = v }
func (h *Handler) Mount(r chi.Router)  { r.Post("/mcp", h.handlePost); r.Get("/mcp", h.handleGet) }

func (h *Handler) handleGet(w http.ResponseWriter, r *http.Request) {
	_, _, err := h.execSvc.AuthorizeConsumerForResource(r.Context(), httpx.ExtractBearerToken(r), httpx.ExtractClientIP(r, h.trustProxy), h.audiences(r))
	if err != nil {
		setMCPAuthChallenge(w, r, h.trustProxy, err)
		mcptransport.WriteFailure(w, r, err)
		return
	}
	mcptransport.WriteSSEStub(w, "bastion-mcp-stream")
}

type clientIPCtxKey struct{}
type consumerScopesCtxKey struct{}

func contextWithConsumerScopes(ctx context.Context, scopes []string) context.Context {
	return context.WithValue(ctx, consumerScopesCtxKey{}, scopes)
}

func consumerScopesFromContext(ctx context.Context) []string {
	v, _ := ctx.Value(consumerScopesCtxKey{}).([]string)
	return v
}

func contextWithClientIP(ctx context.Context, ip string) context.Context {
	return context.WithValue(ctx, clientIPCtxKey{}, ip)
}

func clientIPFromContext(ctx context.Context) string {
	v, _ := ctx.Value(clientIPCtxKey{}).(string)
	return v
}

type consumerAgenticDTO struct {
	OBOEnabled  bool `json:"oboEnabled"`
	OBORequired bool `json:"oboRequired"`
}

type consumerContractDTO struct {
	APIID           string                  `json:"apiId"`
	ToolName        string                  `json:"toolName"`
	Name            string                  `json:"name"`
	Description     string                  `json:"description,omitempty"`
	Kind            contract.CapabilityKind `json:"kind"`
	SideEffect      string                  `json:"sideEffect"`
	Method          string                  `json:"method"`
	Path            string                  `json:"path"`
	Environment     string                  `json:"environment"`
	Deprecated      bool                    `json:"deprecated,omitempty"`
	SunsetAt        string                  `json:"sunsetAt,omitempty"`
	Params          any                     `json:"params,omitempty"`
	EffectiveFields []contract.FieldDef     `json:"effectiveFields"`
	Limits          contract.LimitsConfig   `json:"limits"`
	Agentic         *consumerAgenticDTO     `json:"agentic,omitempty"`
	Query           *contract.QueryConfig   `json:"query,omitempty"`
	RateLimitPerMin int                     `json:"rateLimitPerMin"`
}

func toConsumerContractDTO(c contract.EffectiveContract) consumerContractDTO {
	var ag *consumerAgenticDTO
	if c.IR.Agentic != nil {
		ag = &consumerAgenticDTO{OBOEnabled: c.IR.Agentic.OBOEnabled, OBORequired: c.IR.Agentic.OBORequired}
	}
	return consumerContractDTO{
		APIID:           c.IR.APIID,
		ToolName:        c.IR.ToolName,
		Name:            c.IR.Name,
		Description:     c.IR.Desc,
		Kind:            c.IR.Kind,
		SideEffect:      c.IR.SideEffect,
		Method:          c.IR.Method,
		Path:            c.IR.Path,
		Environment:     c.Environment,
		Deprecated:      c.IR.Deprecated,
		SunsetAt:        c.IR.SunsetAt,
		Params:          c.IR.Params,
		EffectiveFields: c.EffectiveFields,
		Limits:          c.IR.Limits,
		Agentic:         ag,
		Query:           c.IR.Query,
		RateLimitPerMin: c.RateLimitPerMin,
	}
}

func (h *Handler) handlePost(w http.ResponseWriter, r *http.Request) {
	clientIP := httpx.ExtractClientIP(r, h.trustProxy)
	cons, scopes, err := h.execSvc.AuthorizeConsumerForResource(r.Context(), httpx.ExtractBearerToken(r), clientIP, h.audiences(r))
	if err != nil {
		setMCPAuthChallenge(w, r, h.trustProxy, err)
		mcptransport.WriteFailure(w, r, err)
		return
	}
	req, ok := mcptransport.ReadRequest(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	ctx := contextWithConsumerScopes(contextWithClientIP(r.Context(), clientIP), scopes)
	resp := h.HandleRPC(ctx, cons, q.Get("env"), text.FirstNonEmpty(q.Get("mode"), "progressive"),
		r.Header.Get("X-Delegated-User-Token"), text.FirstNonEmpty(r.Header.Get("Mcp-Session-Id"), r.Header.Get("X-Agent-Session-Id")), req)
	mcptransport.WriteResponse(w, r, resp)
}

func (h *Handler) HandleRPC(ctx context.Context, consumer *store.ConsumerRecord, env, mode, delegatedToken, sessionID string, req mcptransport.Request) *mcptransport.Response {
	env = environment.Default(env)
	caps := map[string]any{"tools": map[string]any{"listChanged": true}, "resources": map[string]any{"listChanged": true}}
	switch req.Method {
	case "notifications/initialized":
		return nil
	case "ping":
		return &mcptransport.Response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{}}
	case "initialize":
		pv, _ := req.Params["protocolVersion"].(string)
		return &mcptransport.Response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{
			"protocolVersion": mcptransport.NegotiateVersion(pv), "serverInfo": mcptransport.ServerInfo("bastionsql-consumer-mcp", h.version), "capabilities": caps,
		}}
	case "server/discover":
		return &mcptransport.Response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{
			"resultType": "complete", "supportedVersions": mcptransport.SupportedProtocolVersions, "capabilities": caps,
		}}
	case "tools/list":
		tools, err := h.listTools(ctx, consumer.ID, env, mode)
		if err != nil {
			return mcptransport.FailureResponse(ctx, req, err)
		}
		return &mcptransport.Response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{"tools": tools}}
	case "tools/call":
		toolName, _ := req.Params["name"].(string)
		args, _ := req.Params["arguments"].(map[string]any)
		if args == nil {
			args = map[string]any{}
		}
		return &mcptransport.Response{JSONRPC: "2.0", ID: req.ID, Result: h.callTool(ctx, consumer, env, delegatedToken, sessionID, toolName, args)}
	case "resources/list":
		res, err := h.listResources(ctx, consumer.ID, env)
		if err != nil {
			return mcptransport.FailureResponse(ctx, req, err)
		}
		return &mcptransport.Response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{"resources": res}}
	case "resources/read":
		uri, _ := req.Params["uri"].(string)
		content, err := h.readResource(ctx, consumer.ID, env, uri)
		if err != nil {
			return mcptransport.FailureResponse(ctx, req, err)
		}
		return &mcptransport.Response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{"contents": []map[string]any{{"uri": uri, "mimeType": "application/json", "text": content}}}}
	default:
		return mcptransport.ErrorResponse(req.ID, -32601, fmt.Sprintf("Method %q not found", req.Method))
	}
}

func (h *Handler) listTools(ctx context.Context, consumerID, env, mode string) ([]map[string]any, error) {
	if mode == "direct" {
		contracts, err := h.execSvc.Catalog().VisibleContracts(ctx, consumerID, env)
		if err != nil {
			return nil, err
		}
		contracts = filterContractsByScopes(contracts, consumerScopesFromContext(ctx))
		out := make([]map[string]any, len(contracts))
		for i, c := range contracts {
			out[i] = projectDirectTool(c)
		}
		return out, nil
	}
	return []map[string]any{
		{"name": "bastion_discover_apis", "description": "Discover governed SQL APIs authorized for this consumer (optional toolset filter).", "inputSchema": map[string]any{"type": "object", "properties": map[string]any{"toolset": map[string]any{"type": "string"}}}},
		{"name": "bastion_describe_api", "description": "Inspect parameter contract, effective response fields, and execution limits for an authorized API.", "inputSchema": map[string]any{"type": "object", "required": []string{"apiId"}, "properties": map[string]any{"apiId": map[string]any{"type": "string"}}}},
		{"name": "bastion_invoke_api", "description": "Invoke an authorized governed SQL API with validated parameters, OBO isolation, and guardrails.", "inputSchema": map[string]any{
			"type": "object", "required": []string{"apiId"},
			"properties": map[string]any{
				"apiId": map[string]any{"type": "string"}, "params": map[string]any{"type": "object"},
				"fields": map[string]any{"type": "array", "items": map[string]any{"type": "string"}}, "cursor": map[string]any{"type": "string"},
				"expectedRelease": map[string]any{"type": "string"}, "expectedConsumer": map[string]any{"type": "string"},
				"mode": map[string]any{"type": "string", "enum": []string{"consume", "dry-run", "smoke"}}, "idempotencyKey": map[string]any{"type": "string"}, "approvalTicketId": map[string]any{"type": "string"},
			},
		}},
	}, nil
}

func (h *Handler) callTool(ctx context.Context, consumer *store.ConsumerRecord, env, delegatedToken, sessionID, toolName string, args map[string]any) map[string]any {
	switch toolName {
	case "bastion_discover_apis":
		toolset, _ := args["toolset"].(string)
		contracts, err := h.execSvc.Catalog().VisibleContracts(ctx, consumer.ID, env)
		if err != nil {
			return mcptransport.ToolError(ctx, err, true)
		}
		contracts = filterContractsByScopes(contracts, consumerScopesFromContext(ctx))
		var apis []map[string]any
		for _, c := range contracts {
			if toolset == "" || c.IR.Toolset == toolset {
				apis = append(apis, map[string]any{"apiId": c.IR.APIID, "toolName": c.IR.ToolName, "name": c.IR.Name, "description": c.IR.Desc, "kind": c.IR.Kind, "sideEffect": c.IR.SideEffect, "toolset": c.IR.Toolset})
			}
		}
		return mcptransport.ToolOK(map[string]any{"apis": apis})
	case "bastion_describe_api":
		apiID, _ := args["apiId"].(string)
		rt, err := h.execSvc.Catalog().GetByToolNameEnv(ctx, apiID, env)
		if err != nil {
			return mcptransport.ToolError(ctx, err, true)
		}
		if eff, ok := h.execSvc.Catalog().VisibleContract(ctx, consumer.ID, rt); ok {
			return mcptransport.ToolOK(toConsumerContractDTO(eff))
		}
		return mcptransport.ToolError(ctx, berr.New(berr.CodeForbidden, fmt.Sprintf("API %q is not authorized or does not exist", apiID)), true)
	case "bastion_invoke_api":
		apiID, _ := args["apiId"].(string)
		p, _ := args["params"].(map[string]any)
		if p == nil {
			p = map[string]any{}
		}
		rt, _ := h.execSvc.Catalog().GetByToolNameEnv(ctx, apiID, env)
		if rt != nil {
			apiID = rt.APIID
		}
		return h.invokeBoundAPI(ctx, consumer, env, delegatedToken, sessionID, apiID, rt, p, args)
	default:
		apiID := strings.ReplaceAll(toolName, "_", "-")
		rt, _ := h.execSvc.Catalog().GetByToolNameEnv(ctx, toolName, env)
		if rt != nil {
			apiID = rt.APIID
		}
		p := make(map[string]any, len(args))
		for k, v := range args {
			switch k {
			case "fields", "cursor", "mode", "idempotencyKey", "approvalTicketId":
				continue
			}
			p[k] = v
		}
		meta := map[string]any{}
		for _, k := range []string{"fields", "cursor", "mode", "idempotencyKey", "approvalTicketId"} {
			meta[k] = args[k]
		}
		return h.invokeBoundAPI(ctx, consumer, env, delegatedToken, sessionID, apiID, rt, p, meta)
	}
}

func (h *Handler) invokeBoundAPI(ctx context.Context, consumer *store.ConsumerRecord, env, delegatedToken, sessionID, apiID string, rt *engine.CompiledRoute, paramsMap, metaArgs map[string]any) map[string]any {
	str := func(k string) string { s, _ := metaArgs[k].(string); return s }
	resp, err := h.execSvc.ExecuteConsume(ctx, engine.ConsumeRequest{
		ConsumerOverride: consumer, ClientIP: clientIPFromContext(ctx), APIID: apiID, Environment: env, Channel: store.ChannelMCP,
		CompiledRouteOverride: rt, Params: paramsMap, Scopes: consumerScopesFromContext(ctx),
		RequestedFields: mcptransport.StringSliceArg(metaArgs, "fields"), DelegatedUserToken: delegatedToken,
		ExpectedRelease: str("expectedRelease"), ExpectedConsumer: str("expectedConsumer"),
		IdempotencyKey: str("idempotencyKey"), ApprovalTicketID: str("approvalTicketId"), AgentSessionID: sessionID, Cursor: str("cursor"), Mode: str("mode"),
	})
	if err != nil {
		result := mcptransport.ToolError(ctx, err, true)
		result["traceId"] = observability.FromContext(ctx).TraceID
		return result
	}
	return mcptransport.ToolOK(resp)
}

func (h *Handler) listResources(ctx context.Context, consumerID, env string) ([]map[string]any, error) {
	contracts, err := h.execSvc.Catalog().VisibleContracts(ctx, consumerID, env)
	if err != nil {
		return nil, err
	}
	contracts = filterContractsByScopes(contracts, consumerScopesFromContext(ctx))
	out := []map[string]any{{"uri": "bastion://catalog/summary", "name": "Consumer API Catalog Summary", "description": "Authorized APIs, parameters, and effective fields for this consumer.", "mimeType": "application/json"}}
	for _, c := range contracts {
		out = append(out, map[string]any{"uri": fmt.Sprintf("bastionsql://contracts/%s/%s", c.Environment, c.IR.APIID), "name": c.IR.Name, "description": c.IR.Desc, "mimeType": "application/json"})
	}
	return out, nil
}

func (h *Handler) readResource(ctx context.Context, consumerID, env, uri string) (string, error) {
	if uri == "bastion://catalog/summary" {
		contracts, err := h.execSvc.Catalog().VisibleContracts(ctx, consumerID, env)
		if err != nil {
			return "", err
		}
		contracts = filterContractsByScopes(contracts, consumerScopesFromContext(ctx))
		dtos := make([]consumerContractDTO, len(contracts))
		for i, c := range contracts {
			dtos[i] = toConsumerContractDTO(c)
		}
		b, _ := json.MarshalIndent(map[string]any{"consumerId": consumerID, "environment": env, "apis": dtos}, "", "  ")
		return string(b), nil
	}
	if rest, ok := strings.CutPrefix(uri, "bastionsql://contracts/"); ok {
		parts := strings.SplitN(rest, "/", 2)
		if len(parts) == 2 && parts[0] != "" && parts[1] != "" {
			rt, err := h.execSvc.Catalog().GetByAPIEnv(ctx, parts[1], parts[0])
			if err != nil {
				return "", err
			}
			if c, visible := h.execSvc.Catalog().VisibleContract(ctx, consumerID, rt); visible {
				filtered := filterContractsByScopes([]contract.EffectiveContract{c}, consumerScopesFromContext(ctx))
				if len(filtered) > 0 {
					b, _ := json.MarshalIndent(toConsumerContractDTO(filtered[0]), "", "  ")
					return string(b), nil
				}
			}
			return "", berr.New(berr.CodeNotFound, fmt.Sprintf("Resource %q not found or forbidden", uri))
		}
	}
	return "", berr.New(berr.CodeNotFound, fmt.Sprintf("Resource %q not found or forbidden", uri))
}

func (h *Handler) InvokeToolForAcceptance(ctx context.Context, req engine.ConsumeRequest) (bool, map[string]any, error) {
	req.Channel = store.ChannelMCP
	resp, err := h.execSvc.ExecuteConsume(ctx, req)
	if err != nil {
		return true, mcptransport.ToolError(ctx, err, true), nil
	}
	raw, _ := json.Marshal(resp)
	var structured map[string]any
	_ = json.Unmarshal(raw, &structured)
	return false, structured, nil
}

func filterContractsByScopes(contracts []contract.EffectiveContract, scopes []string) []contract.EffectiveContract {
	if len(scopes) == 0 {
		return contracts
	}
	out := contracts[:0]
	for _, c := range contracts {
		if engine.ScopeAllows(scopes, c.IR.APIID, c.Environment, c.IR.SideEffect) {
			out = append(out, c)
		}
	}
	return out
}

func setMCPAuthChallenge(w http.ResponseWriter, r *http.Request, trustProxy bool, err error) {
	be, ok := berr.AsBastionError(err)
	if !ok || be.Code != berr.CodeUnauthenticated {
		return
	}
	resource := httpx.RequestOrigin(r, trustProxy) + "/.well-known/oauth-protected-resource/mcp"
	w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer resource_metadata="%s"`, resource))
}

func projectDirectTool(c contract.EffectiveContract) map[string]any {
	props := make(map[string]any, len(c.IR.Params))
	var req []string
	for _, p := range c.IR.Params {
		typ := "string"
		switch strings.ToLower(p.Type) {
		case "integer", "int", "int64":
			typ = "integer"
		case "number", "float", "decimal":
			typ = "number"
		case "boolean", "bool":
			typ = "boolean"
		}
		prop := map[string]any{"type": typ}
		if len(p.Enum) > 0 {
			prop["enum"] = p.Enum
		}
		props[p.Name] = prop
		if p.Required {
			req = append(req, p.Name)
		}
	}
	if c.IR.Query != nil {
		for _, f := range c.IR.Query.Filters {
			typ := "string"
			switch strings.ToUpper(f.Type) {
			case "INTEGER":
				typ = "integer"
			case "NUMBER", "NUMERIC":
				typ = "number"
			case "BOOLEAN":
				typ = "boolean"
			}
			prop := map[string]any{
				"type":        typ,
				"description": "Filter operators: " + strings.Join(f.Operators, ", ") + ". Pass field_op=value (e.g. " + f.Name + "_gte=100) or op:value; in:a,b for lists, between:a,b for ranges.",
			}
			if len(f.Enum) > 0 {
				prop["enum"] = f.Enum
			}
			props[f.Name] = prop
		}
		if c.IR.Query.Sort != nil {
			keys := make([]string, 0, len(c.IR.Query.Sort.Columns))
			for k := range c.IR.Query.Sort.Columns {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			desc := "Comma-separated sort keys, prefix - for descending (allowed: " + strings.Join(keys, ", ") + ")"
			if c.IR.Query.Sort.Default != "" {
				desc += "; default: " + c.IR.Query.Sort.Default
			}
			props[c.IR.Query.Sort.Param] = map[string]any{"type": "string", "description": desc}
		}
	}
	schema := map[string]any{"type": "object", "properties": props}
	if len(req) > 0 {
		schema["required"] = req
	}
	return map[string]any{"name": c.IR.ToolName, "description": c.IR.Desc, "inputSchema": schema}
}
