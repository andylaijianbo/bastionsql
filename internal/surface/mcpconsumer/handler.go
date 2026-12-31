package mcpconsumer

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/gob"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcptransport"
	"github.com/go-chi/chi/v5"
	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type Handler struct {
	execSvc    *engine.ExecutionService
	trustProxy bool
	version    string
	publicURL  string
	// trustedOrigins are browser origins allowed to call /mcp cross-origin.
	trustedOrigins []string
	// progressive and direct are shared by every /mcp request of that mode;
	// see serverFor.
	progressive, direct *mcp.Server
}

// SetTrustedOrigins sets the browser origins (BASTION_CORS_ORIGINS) that may
// call /mcp cross-origin. Call before Mount.
func (h *Handler) SetTrustedOrigins(origins []string) { h.trustedOrigins = origins }

func NewHandler(execSvc *engine.ExecutionService) *Handler {
	return &Handler{execSvc: execSvc}
}
func (h *Handler) SetTrustProxy(trust bool) { h.trustProxy = trust }

// SetPublicURL sets the externally visible MCP OAuth resource URL (typically
// the data-plane origin; tokens are matched against its /mcp resource URI).
// When empty, the request origin's /mcp URI is used instead.
func (h *Handler) SetPublicURL(u string) { h.publicURL = u }

func (h *Handler) audiences(r *http.Request) []string {
	return httpx.MCPResourceAudiences(r, h.trustProxy, h.publicURL)
}

// SetVersion sets the build version reported in serverInfo.
func (h *Handler) SetVersion(v string) { h.version = v }

// Mount serves /mcp. Authentication runs first so failures keep BastionSQL's
// HTTP status, JSON-RPC error body and OAuth WWW-Authenticate challenge; the
// authenticated request is then handled by the official MCP SDK.
func (h *Handler) Mount(r chi.Router) {
	h.progressive, h.direct = h.newServer(false), h.newServer(true)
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

// serverFor returns the shared server of the caller's mode. Both servers
// are built once by Mount; nothing caller-specific is registered on them.
// The SDK derives every handler context of a stateless request from
// r.Context(), so the caller, scopes, client IP and trace values set by
// authenticate are read from the handler's ctx and never cross requests.
// What differs per caller (direct-mode tools, resources/list) is computed
// per request by listMiddleware.
func (h *Handler) serverFor(r *http.Request) *mcp.Server {
	c := callerFromContext(r.Context())
	if c == nil {
		return nil
	}
	if c.mode == "direct" {
		return h.direct
	}
	return h.progressive
}

func callerFromContext(ctx context.Context) *caller {
	c, _ := ctx.Value(callerCtxKey{}).(*caller)
	return c
}

func (h *Handler) newServer(direct bool) *mcp.Server {
	srv := mcptransport.NewServer("bastionsql-consumer-mcp", h.version, serverInstructions, mcptransport.Features{Resources: true, Prompts: true})
	if !direct {
		for _, t := range progressiveTools {
			srv.AddTool(t, h.toolHandler(t.Name))
		}
	}
	read := func(ctx context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		uri := req.Params.URI
		c := callerFromContext(ctx)
		if c == nil {
			return nil, mcptransport.ProtocolError(ctx, "resources/read", errNoCaller())
		}
		content, err := h.readResource(ctx, c.consumer.ID, c.env, uri)
		if err != nil {
			return nil, mcptransport.ProtocolError(ctx, "resources/read", err)
		}
		return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{URI: uri, MIMEType: "application/json", Text: content}}}, nil
	}
	srv.AddPrompt(explorePrompt, explorePromptHandler(direct))
	srv.AddResource(catalogSummaryResource, read)
	srv.AddResourceTemplate(&mcp.ResourceTemplate{URITemplate: contractURIPrefix + "{env}/{apiId}", Name: "api-contract", Title: "API contract",
		Description: "Parameter contract, effective response fields and limits of one authorized API.", MIMEType: "application/json"}, read)
	srv.AddReceivingMiddleware(h.listMiddleware(direct))
	return srv
}

// toolHandler runs one tool for the caller carried by ctx.
func (h *Handler) toolHandler(name string) mcp.ToolHandler {
	return mcptransport.SharedToolHandler(true, func(ctx context.Context, args map[string]any) map[string]any {
		c := callerFromContext(ctx)
		if c == nil {
			return mcptransport.ToolError(ctx, errNoCaller(), true)
		}
		return h.callTool(ctx, c.consumer, c.env, c.delegatedToken, c.sessionID, name, args)
	})
}

func errNoCaller() error {
	return berr.New(berr.CodeUnauthenticated, "Missing authenticated MCP caller")
}

// listMiddleware answers the caller-specific methods of a shared server:
// resources/list lists the caller's authorized contracts and, in direct mode,
// tools/list and tools/call resolve against the caller's authorized APIs. The
// results match what a per-caller server with those features registered
// would return: items sorted by URI or name, pages of listPageSize with the
// SDK's cursor encoding, and "unknown tool" for a tool the caller cannot see.
// A catalog failure is a protocol error rather than an empty list.
func (h *Handler) listMiddleware(direct bool) mcp.Middleware {
	return func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
			switch {
			case method == "resources/list":
				return h.listResourcesPage(ctx, req)
			case direct && method == "tools/list":
				return h.listDirectToolsPage(ctx, req)
			case direct && method == "tools/call":
				return h.callDirectTool(ctx, req)
			}
			return next(ctx, method, req)
		}
	}
}

func (h *Handler) listResourcesPage(ctx context.Context, req mcp.Request) (mcp.Result, error) {
	c := callerFromContext(ctx)
	if c == nil {
		return nil, mcptransport.ProtocolError(ctx, "resources/list", errNoCaller())
	}
	resources, err := h.listResources(ctx, c.consumer.ID, c.env)
	if err != nil {
		return nil, mcptransport.ProtocolError(ctx, "resources/list", err)
	}
	var cursor string
	if p, ok := req.GetParams().(*mcp.ListResourcesParams); ok && p != nil {
		cursor = p.Cursor
	}
	page, next, err := paginate(resources, func(r *mcp.Resource) string { return r.URI }, cursor)
	if err != nil {
		return nil, err
	}
	return &mcp.ListResourcesResult{Cacheable: mcp.Cacheable{CacheScope: "private"}, NextCursor: next, Resources: page}, nil
}

func (h *Handler) listDirectToolsPage(ctx context.Context, req mcp.Request) (mcp.Result, error) {
	c := callerFromContext(ctx)
	if c == nil {
		return nil, mcptransport.ProtocolError(ctx, "tools/list", errNoCaller())
	}
	tools, err := h.listDirectTools(ctx, c.consumer.ID, c.env)
	if err != nil {
		return nil, mcptransport.ProtocolError(ctx, "tools/list", err)
	}
	var cursor string
	if p, ok := req.GetParams().(*mcp.ListToolsParams); ok && p != nil {
		cursor = p.Cursor
	}
	page, next, err := paginate(tools, func(t *mcp.Tool) string { return t.Name }, cursor)
	if err != nil {
		return nil, err
	}
	return &mcp.ListToolsResult{Cacheable: mcp.Cacheable{CacheScope: "private"}, NextCursor: next, Tools: page}, nil
}

// callDirectTool runs a direct-mode tool after checking that it is one of
// the caller's listed tools: an API in the caller's environment, named by its
// tool name, with an active binding and a token scope that permits it.
func (h *Handler) callDirectTool(ctx context.Context, req mcp.Request) (mcp.Result, error) {
	c := callerFromContext(ctx)
	ctr, _ := req.(*mcp.CallToolRequest)
	if c == nil || ctr == nil || ctr.Params == nil {
		return nil, mcptransport.ProtocolError(ctx, "tools/call", errNoCaller())
	}
	name := ctr.Params.Name
	rt, err := h.execSvc.Catalog().GetByToolNameEnv(ctx, name, c.env)
	if err != nil {
		return nil, mcptransport.ProtocolError(ctx, "tools/call", err)
	}
	visible := false
	if rt != nil && rt.IR != nil && rt.IR.ToolName == name {
		if eff, ok := h.execSvc.Catalog().VisibleContract(ctx, c.consumer.ID, rt); ok {
			visible = engine.NewScopeMatcher(consumerScopesFromContext(ctx)).Allows(eff.IR.APIID, eff.Environment, eff.IR.SideEffect)
		}
	}
	if !visible {
		return nil, &jsonrpc.Error{Code: jsonrpc.CodeInvalidParams, Message: fmt.Sprintf("unknown tool %q", name)}
	}
	return h.toolHandler(name)(ctx, ctr)
}

// listPageSize matches the PageSize of mcptransport.NewServer.
const listPageSize = 100

// pageToken and the gob+base64 cursor encoding mirror the SDK's own list
// pagination, so a cursor from either decodes to the same position.
type pageToken struct {
	LastUID string
}

// paginate returns the page of items after cursor. items is sorted by uid
// and deduplicated here (a later item wins, as when registering features).
func paginate[T any](items []T, uid func(T) string, cursor string) ([]T, string, error) {
	sorted := make([]T, 0, len(items))
	seen := make(map[string]int, len(items))
	for _, it := range items {
		if i, dup := seen[uid(it)]; dup {
			sorted[i] = it
			continue
		}
		seen[uid(it)] = len(sorted)
		sorted = append(sorted, it)
	}
	sort.SliceStable(sorted, func(i, j int) bool { return uid(sorted[i]) < uid(sorted[j]) })
	if cursor != "" {
		raw, err := base64.URLEncoding.DecodeString(cursor)
		var tok pageToken
		if err != nil || gob.NewDecoder(bytes.NewReader(raw)).Decode(&tok) != nil {
			return nil, "", &jsonrpc.Error{Code: jsonrpc.CodeInvalidParams, Message: "invalid params"}
		}
		sorted = sorted[sort.Search(len(sorted), func(i int) bool { return uid(sorted[i]) > tok.LastUID }):]
	}
	if len(sorted) <= listPageSize {
		return sorted, "", nil
	}
	page := sorted[:listPageSize:listPageSize]
	var buf bytes.Buffer
	if err := gob.NewEncoder(&buf).Encode(pageToken{LastUID: uid(page[len(page)-1])}); err != nil {
		return nil, "", fmt.Errorf("failed to encode page token: %w", err)
	}
	return page, base64.URLEncoding.EncodeToString(buf.Bytes()), nil
}

var catalogSummaryResource = &mcp.Resource{URI: catalogSummaryURI, Name: "catalog-summary", Title: "Consumer API Catalog Summary",
	Description: "Authorized APIs, parameters, and effective fields for this consumer.", MIMEType: "application/json"}

const (
	catalogSummaryURI = "bastion://catalog/summary"
	contractURIPrefix = "bastion://contracts/"
)

// contractResourceURI builds the canonical MCP resource URI for one contract.
// apiId is path-segment escaped so IDs containing '/', '%', '#', '?' or spaces
// round-trip without colliding with URI structure.
func contractResourceURI(env, apiID string) string {
	return contractURIPrefix + url.PathEscape(env) + "/" + url.PathEscape(apiID)
}

// parseContractResourceURI decodes a bastion://contracts/{env}/{apiId} URI.
func parseContractResourceURI(uri string) (env, apiID string, ok bool) {
	rest, found := strings.CutPrefix(uri, contractURIPrefix)
	if !found {
		return "", "", false
	}
	envRaw, apiRaw, split := strings.Cut(rest, "/")
	if !split || envRaw == "" || apiRaw == "" {
		return "", "", false
	}
	env, err1 := url.PathUnescape(envRaw)
	apiID, err2 := url.PathUnescape(apiRaw)
	if err1 != nil || err2 != nil || env == "" || apiID == "" || strings.Contains(env, "/") {
		return "", "", false
	}
	return env, apiID, true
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

// listDirectTools projects the caller's authorized APIs to direct-mode tools.
func (h *Handler) listDirectTools(ctx context.Context, consumerID, env string) ([]*mcp.Tool, error) {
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

// progressiveTools are the same for every caller; they are built once and
// must not be mutated.
var progressiveTools = func() []*mcp.Tool {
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
}()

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

func (h *Handler) callTool(ctx context.Context, consumer *store.ConsumerRecord, env, delegatedToken, sessionID, toolName string, args map[string]any) (toolResult map[string]any) {
	ctx, endSpan := mcptransport.StartToolSpan(ctx, "consumer", toolName)
	defer func() { endSpan(toolResult) }()
	switch toolName {
	case "bastion_discover_apis":
		toolset, _ := args["toolset"].(string)
		mcptransport.Progress(ctx, 1, 2, "loading catalog")
		defer mcptransport.Progress(ctx, 2, 2, "done")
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
		mcptransport.Progress(ctx, 1, 2, "loading contract")
		defer mcptransport.Progress(ctx, 2, 2, "done")
		rt, err := h.execSvc.Catalog().GetByToolNameEnv(ctx, apiID, env)
		if err != nil {
			return mcptransport.ToolError(ctx, err, true)
		}
		// The token's OAuth scopes narrow the binding set exactly as in
		// discover and invoke; an out-of-scope API reads as unauthorized.
		if eff, ok := h.execSvc.Catalog().VisibleContract(ctx, consumer.ID, rt); ok &&
			engine.ScopeAllows(consumerScopesFromContext(ctx), eff.IR.APIID, eff.Environment, eff.IR.SideEffect) {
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
	mcptransport.Progress(ctx, 1, 3, "executing")
	defer mcptransport.Progress(ctx, 3, 3, "done")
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
	mcptransport.Progress(ctx, 2, 3, "formatting result")
	return mcptransport.ToolOK(resp)
}

func (h *Handler) listResources(ctx context.Context, consumerID, env string) ([]*mcp.Resource, error) {
	contracts, err := h.execSvc.Catalog().VisibleContracts(ctx, consumerID, env)
	if err != nil {
		return nil, err
	}
	contracts = filterContractsByScopes(contracts, consumerScopesFromContext(ctx))
	out := make([]*mcp.Resource, 0, len(contracts)+1)
	out = append(out, catalogSummaryResource)
	for _, c := range contracts {
		out = append(out, &mcp.Resource{URI: contractResourceURI(c.Environment, c.IR.APIID), Name: c.IR.APIID, Title: c.IR.Name, Description: c.IR.Desc, MIMEType: "application/json"})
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
	if env, apiID, ok := parseContractResourceURI(uri); ok {
		rt, err := h.execSvc.Catalog().GetByAPIEnv(ctx, apiID, env)
		if err != nil {
			return "", err
		}
		if rt != nil {
			if c, visible := h.execSvc.Catalog().VisibleContract(ctx, consumerID, rt); visible {
				filtered := filterContractsByScopes([]contract.EffectiveContract{c}, consumerScopesFromContext(ctx))
				if len(filtered) > 0 {
					b, _ := json.MarshalIndent(toConsumerContractDTO(filtered[0]), "", "  ")
					return string(b), nil
				}
			}
		}
		return "", berr.New(berr.CodeNotFound, fmt.Sprintf("Resource %q not found or forbidden", uri))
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
	m := engine.NewScopeMatcher(scopes)
	out := make([]contract.EffectiveContract, 0, len(contracts))
	for _, c := range contracts {
		if m.Allows(c.IR.APIID, c.Environment, c.IR.SideEffect) {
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
