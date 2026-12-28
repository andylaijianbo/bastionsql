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
	"github.com/andylaijianbo/bastionsql/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/internal/observability"
	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/andylaijianbo/bastionsql/internal/surface/httpx"
	"github.com/andylaijianbo/bastionsql/internal/surface/mcptransport"
	"github.com/go-chi/chi/v5"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type Handler struct {
	execSvc    *engine.ExecutionService
	trustProxy bool
	version    string
	publicURL  string
	// trustedOrigins are browser origins allowed to call /mcp cross-origin.
	trustedOrigins []string
}

// SetTrustedOrigins sets the browser origins (BASTION_CORS_ORIGINS) that may
// call /mcp cross-origin. Call before Mount.
func (h *Handler) SetTrustedOrigins(origins []string) { h.trustedOrigins = origins }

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

// SetVersion sets the build version reported in serverInfo.
func (h *Handler) SetVersion(v string) { h.version = v }

// Mount serves /mcp. Authentication runs first so failures keep BastionSQL's
// HTTP status, JSON-RPC error body and OAuth WWW-Authenticate challenge; the
// authenticated request is then handled by the official MCP SDK.
func (h *Handler) Mount(r chi.Router) {
	sdk := mcptransport.NewHTTPHandler(h.serverFor, h.trustedOrigins)
	r.Handle("/mcp", h.authenticate(sdk))
}

type callerCtxKey struct{}

// caller is the authenticated identity and request options of one /mcp call.
type caller struct {
	consumer       *store.ConsumerRecord
	env, mode      string
	delegatedToken string
	sessionID      string
}

func (h *Handler) authenticate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		clientIP := httpx.ExtractClientIP(r, h.trustProxy)
		cons, scopes, err := h.execSvc.AuthorizeConsumerForResource(r.Context(), httpx.ExtractBearerToken(r), clientIP, h.audiences(r))
		if err != nil {
			setMCPAuthChallenge(w, r, h.trustProxy, err)
			mcptransport.WriteFailure(w, r, err)
			return
		}
		q := r.URL.Query()
		c := &caller{
			consumer:       cons,
			env:            environment.Default(q.Get("env")),
			mode:           text.FirstNonEmpty(q.Get("mode"), "progressive"),
			delegatedToken: r.Header.Get("X-Delegated-User-Token"),
			sessionID:      text.FirstNonEmpty(r.Header.Get("Mcp-Session-Id"), r.Header.Get("X-Agent-Session-Id")),
		}
		ctx := contextWithConsumerScopes(contextWithClientIP(r.Context(), clientIP), scopes)
		next.ServeHTTP(w, r.WithContext(context.WithValue(ctx, callerCtxKey{}, c)))
	})
}

const serverInstructions = "BastionSQL exposes governed SQL APIs. In progressive mode call bastion_discover_apis, " +
	"then bastion_describe_api for the parameter contract, then bastion_invoke_api. Writes require an idempotencyKey " +
	"and may return BASTION_WRITE_APPROVAL_REQUIRED until a reviewer issues an approvalTicketId. Errors carry a code, " +
	"retryable flag and remediation hint in structuredContent.error."

// serverFor builds the MCP server for one authenticated request. Tools and
// resources depend on the caller's grants, so the server is per request; with
// the stateless transport this costs one catalog lookup per call.
func (h *Handler) serverFor(r *http.Request) *mcp.Server {
	reqCtx := r.Context()
	c, _ := reqCtx.Value(callerCtxKey{}).(*caller)
	if c == nil {
		return nil
	}
	srv := mcptransport.NewServer("bastionsql-consumer-mcp", h.version, serverInstructions, true)
	tools, err := h.listTools(reqCtx, c.consumer.ID, c.env, c.mode)
	if err != nil {
		// tools/list must fail visibly rather than return an empty list.
		srv.AddReceivingMiddleware(failMethodsMiddleware(reqCtx, "tools/", err))
	}
	for _, t := range tools {
		name := t.Name
		srv.AddTool(t, mcptransport.ToolHandler(reqCtx, true, func(ctx context.Context, args map[string]any) map[string]any {
			return h.callTool(ctx, c.consumer, c.env, c.delegatedToken, c.sessionID, name, args)
		}))
	}
	h.addResources(reqCtx, srv, c)
	return srv
}

// failMethodsMiddleware turns a catalog failure into a protocol error on
// every method under prefix ("tools/" or "resources/") instead of answering
// with an empty, misleading list.
func failMethodsMiddleware(reqCtx context.Context, prefix string, cause error) mcp.Middleware {
	return func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
			if strings.HasPrefix(method, prefix) {
				return nil, mcptransport.ProtocolError(reqCtx, method, cause)
			}
			return next(ctx, method, req)
		}
	}
}

func (h *Handler) addResources(reqCtx context.Context, srv *mcp.Server, c *caller) {
	read := func(ctx context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		uri := req.Params.URI
		content, err := h.readResource(mcptransport.WithRequestValues(ctx, reqCtx), c.consumer.ID, c.env, uri)
		if err != nil {
			return nil, mcptransport.ProtocolError(reqCtx, "resources/read", err)
		}
		return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{URI: uri, MIMEType: "application/json", Text: content}}}, nil
	}
	srv.AddResource(&mcp.Resource{URI: catalogSummaryURI, Name: "catalog-summary", Title: "Consumer API Catalog Summary",
		Description: "Authorized APIs, parameters, and effective fields for this consumer.", MIMEType: "application/json"}, read)
	srv.AddResourceTemplate(&mcp.ResourceTemplate{URITemplate: contractURIPrefix + "{env}/{apiId}", Name: "api-contract", Title: "API contract",
		Description: "Parameter contract, effective response fields and limits of one authorized API.", MIMEType: "application/json"}, read)
	// Accept the pre-1.0 URI scheme so existing clients keep resolving.
	srv.AddResourceTemplate(&mcp.ResourceTemplate{URITemplate: legacyContractURIPrefix + "{env}/{apiId}", Name: "api-contract-legacy", Title: "API contract (legacy URI)",
		Description: "Deprecated alias of " + contractURIPrefix + "{env}/{apiId}.", MIMEType: "application/json"}, read)
	resources, err := h.listResources(reqCtx, c.consumer.ID, c.env)
	if err != nil {
		srv.AddReceivingMiddleware(failMethodsMiddleware(reqCtx, "resources/", err))
		return
	}
	for _, res := range resources {
		if res.URI != catalogSummaryURI {
			srv.AddResource(res, read)
		}
	}
}

const (
	catalogSummaryURI       = "bastion://catalog/summary"
	contractURIPrefix       = "bastion://contracts/"
	legacyContractURIPrefix = "bastionsql://contracts/"
)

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

func (h *Handler) listTools(ctx context.Context, consumerID, env, mode string) ([]*mcp.Tool, error) {
	if mode == "direct" {
		contracts, err := h.execSvc.Catalog().VisibleContracts(ctx, consumerID, env)
		if err != nil {
			return nil, err
		}
		contracts = filterContractsByScopes(contracts, consumerScopesFromContext(ctx))
		out := make([]*mcp.Tool, len(contracts))
		for i, c := range contracts {
			out[i] = projectDirectTool(c)
		}
		return out, nil
	}
	return progressiveTools(), nil
}

func progressiveTools() []*mcp.Tool {
	str := map[string]any{"type": "string"}
	readOnly := &mcp.ToolAnnotations{ReadOnlyHint: true, IdempotentHint: true, OpenWorldHint: mcptransport.BoolPtr(false)}
	return []*mcp.Tool{
		{
			Name:        "bastion_discover_apis",
			Title:       "Discover APIs",
			Description: "List the governed SQL APIs this consumer is authorized to call in the current environment. Filter by toolset to narrow a large catalog. Start here, then call bastion_describe_api.",
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{
				"toolset": map[string]any{"type": "string", "description": "Only return APIs in this toolset (business domain), e.g. \"commerce\"."},
			}},
			OutputSchema: map[string]any{"type": "object", "properties": map[string]any{
				"apis": map[string]any{"type": "array", "items": map[string]any{"type": "object", "properties": map[string]any{
					"apiId": str, "toolName": str, "name": str, "description": str, "kind": str, "toolset": str,
					"sideEffect": map[string]any{"type": "string", "description": "\"read\" or a write effect; writes need idempotencyKey."},
				}}},
			}},
			Annotations: readOnly,
		},
		{
			Name:        "bastion_describe_api",
			Title:       "Describe API",
			Description: "Return the parameter contract, the response fields this consumer may receive, execution limits and OBO requirements of one authorized API. Call before bastion_invoke_api.",
			InputSchema: map[string]any{"type": "object", "required": []string{"apiId"}, "properties": map[string]any{
				"apiId": map[string]any{"type": "string", "description": "apiId or toolName returned by bastion_discover_apis."},
			}},
			OutputSchema: map[string]any{"type": "object", "properties": map[string]any{
				"apiId": str, "toolName": str, "name": str, "description": str, "sideEffect": str, "method": str, "path": str, "environment": str,
				"params":          map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
				"effectiveFields": map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
				"limits":          map[string]any{"type": "object"},
			}},
			Annotations: readOnly,
		},
		{
			Name:        "bastion_invoke_api",
			Title:       "Invoke API",
			Description: "Call an authorized API with validated parameters. Read APIs return rows in data and paging info in meta (pass meta.nextCursor as cursor for the next page). Write APIs require idempotencyKey; reuse the same key when retrying so the write runs once. Use mode \"dry-run\" to validate without executing.",
			InputSchema: map[string]any{"type": "object", "required": []string{"apiId"}, "properties": map[string]any{
				"apiId":            map[string]any{"type": "string", "description": "apiId or toolName returned by bastion_discover_apis."},
				"params":           map[string]any{"type": "object", "description": "API parameters as declared by bastion_describe_api."},
				"fields":           map[string]any{"type": "array", "items": str, "description": "Subset of effective fields to return."},
				"cursor":           map[string]any{"type": "string", "description": "meta.nextCursor from the previous page."},
				"expectedRelease":  map[string]any{"type": "string", "description": "Fail instead of running if the active release differs."},
				"expectedConsumer": map[string]any{"type": "string", "description": "Fail instead of running if the credential belongs to another consumer."},
				"mode":             map[string]any{"type": "string", "enum": []string{"consume", "dry-run", "smoke"}, "description": "consume (default) executes; dry-run validates only."},
				"idempotencyKey":   map[string]any{"type": "string", "description": "Required for writes. Unique per logical write; reuse it on retry."},
				"approvalTicketId": map[string]any{"type": "string", "description": "Reviewer-issued ticket for writes that need approval."},
			}},
			OutputSchema: invokeOutputSchema(nil),
			Annotations:  &mcp.ToolAnnotations{ReadOnlyHint: false, DestructiveHint: mcptransport.BoolPtr(true), IdempotentHint: false, OpenWorldHint: mcptransport.BoolPtr(false)},
		},
	}
}

// invokeOutputSchema describes ConsumeResponse. When fields are known the row
// object lists them.
func invokeOutputSchema(fields []contract.FieldDef) map[string]any {
	row := map[string]any{"type": "object"}
	if len(fields) > 0 {
		props := make(map[string]any, len(fields))
		for _, f := range fields {
			props[f.Name] = contract.FieldJSONSchema(f)
		}
		row["properties"] = props
	}
	return map[string]any{"type": "object", "properties": map[string]any{
		"data": map[string]any{"type": "array", "items": row},
		"meta": map[string]any{"type": "object", "properties": map[string]any{
			"rowCount":   map[string]any{"type": "integer"},
			"truncated":  map[string]any{"type": "boolean"},
			"nextCursor": map[string]any{"type": "string", "description": "Pass as cursor to fetch the next page."},
			"traceId":    map[string]any{"type": "string"},
		}},
	}}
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
		// Reserved control arguments are only taken as such when the API does
		// not declare a parameter of the same name; a declared parameter wins.
		declared := map[string]bool{}
		if rt != nil {
			for _, pd := range rt.IR.Params {
				declared[pd.Name] = true
			}
		}
		p := make(map[string]any, len(args))
		meta := map[string]any{}
		for k, v := range args {
			if directReservedArgs[k] && !declared[k] {
				meta[k] = v
				continue
			}
			p[k] = v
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

func (h *Handler) listResources(ctx context.Context, consumerID, env string) ([]*mcp.Resource, error) {
	contracts, err := h.execSvc.Catalog().VisibleContracts(ctx, consumerID, env)
	if err != nil {
		return nil, err
	}
	contracts = filterContractsByScopes(contracts, consumerScopesFromContext(ctx))
	out := []*mcp.Resource{{URI: catalogSummaryURI, Name: "catalog-summary", Description: "Authorized APIs, parameters, and effective fields for this consumer.", MIMEType: "application/json"}}
	for _, c := range contracts {
		out = append(out, &mcp.Resource{URI: contractURIPrefix + c.Environment + "/" + c.IR.APIID, Name: c.IR.APIID, Title: c.IR.Name, Description: c.IR.Desc, MIMEType: "application/json"})
	}
	return out, nil
}

func (h *Handler) readResource(ctx context.Context, consumerID, env, uri string) (string, error) {
	if uri == catalogSummaryURI {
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
	rest, ok := strings.CutPrefix(uri, contractURIPrefix)
	if !ok {
		rest, ok = strings.CutPrefix(uri, legacyContractURIPrefix)
	}
	if ok {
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

// directReservedArgs are control arguments accepted by every direct-mode
// tool next to the API's own parameters.
var directReservedArgs = map[string]bool{"fields": true, "cursor": true, "mode": true, "idempotencyKey": true, "approvalTicketId": true}

// projectDirectTool maps one authorized API to a direct-mode MCP tool: its
// parameters (contract.ParamJSONSchema, the same schema OpenAPI publishes),
// declared filters
// and sort keys, the reserved control arguments, an output schema built from
// the consumer's effective fields, and annotations derived from its side
// effect.
func projectDirectTool(c contract.EffectiveContract) *mcp.Tool {
	props := map[string]any{}
	var req []string
	for _, p := range c.IR.Params {
		props[p.Name] = contract.ParamJSONSchema(p)
		if p.Required {
			req = append(req, p.Name)
		}
	}
	if c.IR.Query != nil {
		for _, f := range c.IR.Query.Filters {
			prop := contract.ParamJSONSchema(params.ParamDef{Name: f.Name, Type: f.Type, Enum: f.Enum})
			prop["description"] = "Filter operators: " + strings.Join(f.Operators, ", ") + ". Pass field_op=value (e.g. " + f.Name + "_gte=100) or op:value; in:a,b for lists, between:a,b for ranges."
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
	isRead := strings.EqualFold(c.IR.SideEffect, "read")
	reserved := map[string]any{
		"fields": map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Subset of response fields to return."},
		"mode":   map[string]any{"type": "string", "enum": []string{"consume", "dry-run", "smoke"}, "description": "consume (default) executes; dry-run validates only."},
	}
	if c.IR.Pagination != nil {
		reserved["cursor"] = map[string]any{"type": "string", "description": "meta.nextCursor from the previous page."}
	}
	if !isRead {
		reserved["idempotencyKey"] = map[string]any{"type": "string", "description": "Required. Unique per logical write; reuse it when retrying so the write runs once."}
		reserved["approvalTicketId"] = map[string]any{"type": "string", "description": "Reviewer-issued ticket for writes above the approval threshold."}
		req = append(req, "idempotencyKey")
	}
	for k, v := range reserved {
		if _, taken := props[k]; !taken {
			props[k] = v
		}
	}
	schema := map[string]any{"type": "object", "properties": props}
	if len(req) > 0 {
		schema["required"] = req
	}
	ann := &mcp.ToolAnnotations{Title: c.IR.Name, ReadOnlyHint: true, IdempotentHint: true, OpenWorldHint: mcptransport.BoolPtr(false)}
	if !isRead {
		// A write keyed by idempotencyKey runs once, but the annotation
		// describes the arguments alone, so it is not idempotent.
		ann = &mcp.ToolAnnotations{Title: c.IR.Name, ReadOnlyHint: false, DestructiveHint: mcptransport.BoolPtr(true), IdempotentHint: false, OpenWorldHint: mcptransport.BoolPtr(false)}
	}
	desc := c.IR.Desc
	if desc == "" {
		desc = c.IR.Name
	}
	switch {
	case c.IR.Deprecated && c.IR.SunsetAt != "":
		desc = "[Deprecated, sunset " + c.IR.SunsetAt + "] " + desc
	case c.IR.Deprecated:
		desc = "[Deprecated] " + desc
	}
	return &mcp.Tool{Name: c.IR.ToolName, Title: c.IR.Name, Description: desc, InputSchema: schema, OutputSchema: invokeOutputSchema(c.EffectiveFields), Annotations: ann}
}
