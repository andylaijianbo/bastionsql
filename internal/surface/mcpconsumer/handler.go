package mcpconsumer

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/go-chi/chi/v5"
)

var SupportedProtocolVersions = []string{
	"2026-07-28",
	"2025-11-25",
	"2025-06-18",
	"2025-03-26",
	"2024-11-05",
}

const LatestProtocolVersion = "2026-07-28"

// Handler exposes the Data Plane Streamable HTTP MCP endpoint at /mcp.
type Handler struct {
	store   store.Store
	execSvc *engine.ExecutionService
}

func NewHandler(st store.Store, execSvc *engine.ExecutionService) *Handler {
	return &Handler{store: st, execSvc: execSvc}
}

func (h *Handler) Mount(r chi.Router) {
	r.Post("/mcp", h.handlePost)
	r.Get("/mcp", h.handleGet)
}

type jsonRPCRequest struct {
	JSONRPC string         `json:"jsonrpc"`
	ID      any            `json:"id,omitempty"`
	Method  string         `json:"method"`
	Params  map[string]any `json:"params,omitempty"`
}

type jsonRPCResponse struct {
	JSONRPC string `json:"jsonrpc"`
	ID      any    `json:"id"`
	Result  any    `json:"result,omitempty"`
	Error   any    `json:"error,omitempty"`
}

func (h *Handler) handleGet(w http.ResponseWriter, r *http.Request) {
	// Streamable HTTP SSE stream stub for 2024-11-05 / 2025-* session probes
	if _, err := h.authenticateConsumer(r); err != nil {
		w.WriteHeader(http.StatusUnauthorized)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(": bastion-mcp-stream\n\n"))
}

func (h *Handler) handlePost(w http.ResponseWriter, r *http.Request) {
	token := extractBearer(r)
	consumer, err := h.execSvc.AuthenticateConsumer(r.Context(), token)
	if err != nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_ = json.NewEncoder(w).Encode(jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      nil,
			Error: map[string]any{
				"code":    -32001,
				"message": err.Error(),
			},
		})
		return
	}

	body, err := io.ReadAll(io.LimitReader(r.Body, 2*1024*1024))
	if err != nil {
		http.Error(w, "read body failed", http.StatusBadRequest)
		return
	}
	var req jsonRPCRequest
	if err := json.Unmarshal(body, &req); err != nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      nil,
			Error:   map[string]any{"code": -32700, "message": "Parse error"},
		})
		return
	}

	env := strings.TrimSpace(r.URL.Query().Get("env"))
	if env == "" {
		env = "prod"
	}
	mode := strings.TrimSpace(r.URL.Query().Get("mode"))
	if mode == "" {
		mode = "progressive"
	}
	delegatedToken := r.Header.Get("X-Delegated-User-Token")
	sessionID := r.Header.Get("Mcp-Session-Id")
	if sessionID == "" {
		sessionID = r.Header.Get("X-Agent-Session-Id")
	}

	resp := h.HandleRPC(r.Context(), consumer, token, env, mode, delegatedToken, sessionID, req)
	if resp == nil {
		w.WriteHeader(http.StatusAccepted)
		return
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if pv := r.Header.Get("MCP-Protocol-Version"); pv != "" {
		w.Header().Set("MCP-Protocol-Version", pv)
	}
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(resp)
}

func (h *Handler) HandleRPC(
	ctx context.Context,
	consumer *store.ConsumerRecord,
	consumerToken string,
	env string,
	mode string,
	delegatedToken string,
	sessionID string,
	req jsonRPCRequest,
) *jsonRPCResponse {
	switch req.Method {
	case "notifications/initialized":
		return nil

	case "ping":
		return &jsonRPCResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{}}

	case "initialize":
		requested, _ := req.Params["protocolVersion"].(string)
		negotiated := negotiateVersion(requested)
		return &jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": negotiated,
				"serverInfo": map[string]string{
					"name":    "bastionsql-consumer-mcp",
					"version": "1.0.0",
				},
				"capabilities": map[string]any{
					"tools":     map[string]any{"listChanged": true},
					"resources": map[string]any{"listChanged": true},
				},
			},
		}

	case "server/discover":
		return &jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"resultType":        "complete",
				"supportedVersions": SupportedProtocolVersions,
				"capabilities": map[string]any{
					"tools":     map[string]any{"listChanged": true},
					"resources": map[string]any{"listChanged": true},
				},
			},
		}

	case "tools/list":
		tools, err := h.listTools(ctx, consumer.ID, env, mode)
		if err != nil {
			return rpcError(req.ID, -32603, err.Error())
		}
		return &jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{"tools": tools},
		}

	case "tools/call":
		toolName, _ := req.Params["name"].(string)
		args, _ := req.Params["arguments"].(map[string]any)
		if args == nil {
			args = map[string]any{}
		}
		res := h.callTool(ctx, consumer, consumerToken, env, delegatedToken, sessionID, toolName, args)
		return &jsonRPCResponse{JSONRPC: "2.0", ID: req.ID, Result: res}

	case "resources/list":
		resources, err := h.listResources(ctx, consumer.ID, env)
		if err != nil {
			return rpcError(req.ID, -32603, err.Error())
		}
		return &jsonRPCResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{"resources": resources}}

	case "resources/read":
		uri, _ := req.Params["uri"].(string)
		content, err := h.readResource(ctx, consumer.ID, env, uri)
		if err != nil {
			return rpcError(req.ID, -32002, err.Error())
		}
		return &jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"contents": []map[string]any{
					{"uri": uri, "mimeType": "application/json", "text": content},
				},
			},
		}

	default:
		return rpcError(req.ID, -32601, fmt.Sprintf("Method %q not found", req.Method))
	}
}

func (h *Handler) listTools(ctx context.Context, consumerID, env, mode string) ([]map[string]any, error) {
	if mode == "direct" {
		contracts, err := h.loadContracts(ctx, consumerID, env)
		if err != nil {
			return nil, err
		}
		out := make([]map[string]any, 0, len(contracts))
		for _, c := range contracts {
			out = append(out, projectDirectTool(c))
		}
		return out, nil
	}

	return []map[string]any{
		{
			"name":        "bastion_discover_apis",
			"description": "Discover governed SQL APIs authorized for this consumer (optional toolset filter).",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"toolset": map[string]any{"type": "string", "description": "Optional domain toolset filter."},
				},
			},
		},
		{
			"name":        "bastion_describe_api",
			"description": "Inspect parameter contract, effective response fields, and execution limits for an authorized API.",
			"inputSchema": map[string]any{
				"type":     "object",
				"required": []string{"apiId"},
				"properties": map[string]any{
					"apiId": map[string]any{"type": "string"},
				},
			},
		},
		{
			"name":        "bastion_invoke_api",
			"description": "Invoke an authorized governed SQL API with validated parameters, OBO isolation, and guardrails.",
			"inputSchema": map[string]any{
				"type":     "object",
				"required": []string{"apiId"},
				"properties": map[string]any{
					"apiId":            map[string]any{"type": "string"},
					"params":           map[string]any{"type": "object"},
					"fields":           map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					"cursor":           map[string]any{"type": "string"},
					"mode":             map[string]any{"type": "string", "enum": []string{"consume", "dry-run"}},
					"idempotencyKey":   map[string]any{"type": "string"},
					"approvalTicketId": map[string]any{"type": "string"},
				},
			},
		},
	}, nil
}

func (h *Handler) callTool(
	ctx context.Context,
	consumer *store.ConsumerRecord,
	consumerToken string,
	env string,
	delegatedToken string,
	sessionID string,
	toolName string,
	args map[string]any,
) map[string]any {
	switch toolName {
	case "bastion_discover_apis":
		toolsetFilter, _ := args["toolset"].(string)
		contracts, err := h.loadContracts(ctx, consumer.ID, env)
		if err != nil {
			return toolErrorResult(err)
		}
		var apis []map[string]any
		for _, c := range contracts {
			if toolsetFilter != "" && c.IR.Toolset != toolsetFilter {
				continue
			}
			apis = append(apis, map[string]any{
				"apiId":       c.IR.APIID,
				"toolName":    c.IR.ToolName,
				"name":        c.IR.Name,
				"description": c.IR.Desc,
				"kind":        c.IR.Kind,
				"sideEffect":  c.IR.SideEffect,
				"toolset":     c.IR.Toolset,
			})
		}
		return toolSuccessResult(map[string]any{"apis": apis})

	case "bastion_describe_api":
		apiID, _ := args["apiId"].(string)
		contracts, err := h.loadContracts(ctx, consumer.ID, env)
		if err != nil {
			return toolErrorResult(err)
		}
		for _, c := range contracts {
			if c.IR.APIID == apiID || c.IR.ToolName == apiID {
				return toolSuccessResult(map[string]any{
					"apiId":           c.IR.APIID,
					"toolName":        c.IR.ToolName,
					"kind":            c.IR.Kind,
					"params":          c.IR.Params,
					"effectiveFields": c.EffectiveFields,
					"limits":          c.IR.Limits,
					"agentic":         c.IR.Agentic,
				})
			}
		}
		return toolErrorResult(berr.New(berr.CodeForbidden, fmt.Sprintf("API %q is not authorized or does not exist", apiID)))

	case "bastion_invoke_api":
		apiID, _ := args["apiId"].(string)
		paramsMap, _ := args["params"].(map[string]any)
		if paramsMap == nil {
			paramsMap = map[string]any{}
		}
		var reqFields []string
		if rawFields, ok := args["fields"].([]any); ok {
			for _, f := range rawFields {
				if s, ok := f.(string); ok {
					reqFields = append(reqFields, s)
				}
			}
		}
		cursor, _ := args["cursor"].(string)
		mode, _ := args["mode"].(string)
		idemKey, _ := args["idempotencyKey"].(string)
		ticketID, _ := args["approvalTicketId"].(string)

		return h.invokeBoundAPI(ctx, consumer, consumerToken, env, delegatedToken, sessionID, apiID, paramsMap, reqFields, cursor, mode, idemKey, ticketID)

	default:
		// Direct bound tool call: toolName maps from apiId (underscores -> hyphens) or matches IR.ToolName
		apiID := strings.ReplaceAll(toolName, "_", "-")
		contracts, _ := h.loadContracts(ctx, consumer.ID, env)
		for _, c := range contracts {
			if c.IR.ToolName == toolName || c.IR.APIID == toolName {
				apiID = c.IR.APIID
				break
			}
		}
		paramsCopy := make(map[string]any, len(args))
		for k, v := range args {
			if k == "fields" || k == "cursor" || k == "mode" || k == "idempotencyKey" || k == "approvalTicketId" {
				continue
			}
			paramsCopy[k] = v
		}
		var reqFields []string
		if rawFields, ok := args["fields"].([]any); ok {
			for _, f := range rawFields {
				if s, ok := f.(string); ok {
					reqFields = append(reqFields, s)
				}
			}
		}
		cursor, _ := args["cursor"].(string)
		mode, _ := args["mode"].(string)
		idemKey, _ := args["idempotencyKey"].(string)
		ticketID, _ := args["approvalTicketId"].(string)

		return h.invokeBoundAPI(ctx, consumer, consumerToken, env, delegatedToken, sessionID, apiID, paramsCopy, reqFields, cursor, mode, idemKey, ticketID)
	}
}

func (h *Handler) invokeBoundAPI(
	ctx context.Context,
	consumer *store.ConsumerRecord,
	consumerToken string,
	env string,
	delegatedToken string,
	sessionID string,
	apiID string,
	paramsMap map[string]any,
	reqFields []string,
	cursor string,
	mode string,
	idemKey string,
	ticketID string,
) map[string]any {
	resp, err := h.execSvc.ExecuteConsume(ctx, engine.ConsumeRequest{
		CredentialToken:    consumerToken,
		ConsumerOverride:   consumer,
		APIID:              apiID,
		Environment:        env,
		Channel:            "mcp",
		Params:             paramsMap,
		RequestedFields:    reqFields,
		DelegatedUserToken: delegatedToken,
		IdempotencyKey:     idemKey,
		ApprovalTicketID:   ticketID,
		AgentSessionID:     sessionID,
		Cursor:             cursor,
		Mode:               mode,
	})
	if err != nil {
		return toolErrorResult(err)
	}
	return toolSuccessResult(resp)
}

func (h *Handler) listResources(ctx context.Context, consumerID, env string) ([]map[string]any, error) {
	contracts, err := h.loadContracts(ctx, consumerID, env)
	if err != nil {
		return nil, err
	}
	out := []map[string]any{
		{
			"uri":         "bastion://catalog/summary",
			"name":        "Consumer Catalog Summary",
			"description": "Summary of all governed APIs authorized for this consumer.",
			"mimeType":    "application/json",
		},
	}
	for _, c := range contracts {
		out = append(out, map[string]any{
			"uri":         fmt.Sprintf("bastion://apis/%s/contract", c.IR.APIID),
			"name":        c.IR.Name,
			"description": c.IR.Desc,
			"mimeType":    "application/json",
		})
	}
	return out, nil
}

func (h *Handler) readResource(ctx context.Context, consumerID, env, uri string) (string, error) {
	contracts, err := h.loadContracts(ctx, consumerID, env)
	if err != nil {
		return "", err
	}
	if uri == "bastion://catalog/summary" {
		var items []map[string]any
		for _, c := range contracts {
			items = append(items, map[string]any{
				"apiId":       c.IR.APIID,
				"toolName":    c.IR.ToolName,
				"kind":        c.IR.Kind,
				"environment": c.Environment,
			})
		}
		b, _ := json.MarshalIndent(map[string]any{"apis": items}, "", "  ")
		return string(b), nil
	}
	if strings.HasPrefix(uri, "bastion://apis/") && strings.HasSuffix(uri, "/contract") {
		apiID := strings.TrimSuffix(strings.TrimPrefix(uri, "bastion://apis/"), "/contract")
		for _, c := range contracts {
			if c.IR.APIID == apiID {
				b, _ := json.MarshalIndent(c, "", "  ")
				return string(b), nil
			}
		}
	}
	return "", fmt.Errorf("resource %q not found or unauthorized", uri)
}

func (h *Handler) loadContracts(ctx context.Context, consumerID, env string) ([]contract.EffectiveContract, error) {
	bindings, err := h.store.ListBindings(ctx, store.BindingFilter{
		ConsumerID:  consumerID,
		Environment: env,
	})
	if err != nil {
		return nil, err
	}
	var out []contract.EffectiveContract
	for _, b := range bindings {
		if b.RevokedAt != nil {
			continue
		}
		rel, err := h.store.GetActiveRelease(ctx, b.APIID, b.Environment)
		if err != nil || rel == nil {
			continue
		}
		var def contract.APIDefinition
		if err := json.Unmarshal(rel.DefinitionJSON, &def); err != nil {
			continue
		}
		ir, err := contract.CompileCapabilityIR(b.APIID, def)
		if err != nil {
			continue
		}
		out = append(out, contract.ProjectEffectiveFields(ir, b.Environment, b.AllowedFields, b.RateLimitPerMin))
	}
	return out, nil
}

func projectDirectTool(c contract.EffectiveContract) map[string]any {
	props := make(map[string]any, len(c.IR.Params)+1)
	var req []string
	for _, p := range c.IR.Params {
		props[p.Name] = map[string]any{"type": "string"}
		if p.Required {
			req = append(req, p.Name)
		}
	}
	fieldNames := make([]string, 0, len(c.EffectiveFields))
	for _, f := range c.EffectiveFields {
		fieldNames = append(fieldNames, f.Name)
	}
	props["fields"] = map[string]any{
		"type":  "array",
		"items": map[string]any{"type": "string", "enum": fieldNames},
	}
	schema := map[string]any{
		"type":       "object",
		"properties": props,
	}
	if len(req) > 0 {
		schema["required"] = req
	}
	return map[string]any{
		"name":        c.IR.ToolName,
		"description": c.IR.Desc,
		"inputSchema": schema,
	}
}

func (h *Handler) authenticateConsumer(r *http.Request) (*store.ConsumerRecord, error) {
	return h.execSvc.AuthenticateConsumer(r.Context(), extractBearer(r))
}

func negotiateVersion(requested string) string {
	for _, v := range SupportedProtocolVersions {
		if v == requested {
			return v
		}
	}
	return LatestProtocolVersion
}

func extractBearer(r *http.Request) string {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		return strings.TrimSpace(auth[7:])
	}
	return ""
}

func toolSuccessResult(payload any) map[string]any {
	b, _ := json.MarshalIndent(payload, "", "  ")
	return map[string]any{
		"content": []map[string]any{
			{"type": "text", "text": string(b)},
		},
		"structuredContent": payload,
		"isError":           false,
	}
}

func toolErrorResult(err error) map[string]any {
	if be, ok := berr.AsBastionError(err); ok {
		return map[string]any{
			"content": []map[string]any{
				{"type": "text", "text": fmt.Sprintf("%s: %s (Trace: %s)", be.Code, be.Message, be.TraceID)},
			},
			"isError": true,
			"remediation": map[string]any{
				"code":            be.Code,
				"retryable":       be.Retryable,
				"action":          be.Action,
				"remediationHint": be.RemediationHint,
				"details":         be.Details,
			},
		}
	}
	return map[string]any{
		"content": []map[string]any{
			{"type": "text", "text": err.Error()},
		},
		"isError": true,
	}
}

func rpcError(id any, code int, msg string) *jsonRPCResponse {
	return &jsonRPCResponse{
		JSONRPC: "2.0",
		ID:      id,
		Error: map[string]any{
			"code":    code,
			"message": msg,
		},
	}
}

// InvokeToolForAcceptance executes a consumer MCP invocation using pre-built Acceptance overrides
// and returns the MCP structuredContent map without going through HTTP transport loops.
func (h *Handler) InvokeToolForAcceptance(ctx context.Context, req engine.ConsumeRequest) (bool, map[string]any, error) {
	req.Channel = "mcp"
	resp, err := h.execSvc.ExecuteConsume(ctx, req)
	if err != nil {
		res := toolErrorResult(err)
		return true, res, nil
	}
	res := toolSuccessResult(resp)
	raw, _ := json.Marshal(res["structuredContent"])
	var structured map[string]any
	_ = json.Unmarshal(raw, &structured)
	return false, structured, nil
}
