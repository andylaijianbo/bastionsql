package mcpauthor

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	"github.com/bastionsql/bastionsql/internal/governance"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/go-chi/chi/v5"
)

var forbiddenLifecycleToolPattern = regexp.MustCompile(`(?i)(approve|reject|activate|rollback|publish|delete_release)`)

// Handler exposes the Control Plane AI Authoring MCP endpoint (/mcp-author).
// Strictly enforces author token authentication (bsql_a_*) and exposes only the
// 6 safe authoring/proposing tools; human approval/activation/rollback tools are forbidden.
type Handler struct {
	store      store.Store
	gov        *governance.Service
	execSvc    *engine.ExecutionService
	dsRegistry *datasource.Registry
}

func NewHandler(st store.Store, gov *governance.Service, execSvc *engine.ExecutionService, dsRegistry *datasource.Registry) *Handler {
	return &Handler{
		store:      st,
		gov:        gov,
		execSvc:    execSvc,
		dsRegistry: dsRegistry,
	}
}

func (h *Handler) Mount(r chi.Router) {
	r.Post("/mcp-author", h.handlePost)
	r.Get("/mcp-author", h.handleGet)
}

type rpcRequest struct {
	JSONRPC string         `json:"jsonrpc"`
	ID      any            `json:"id,omitempty"`
	Method  string         `json:"method"`
	Params  map[string]any `json:"params,omitempty"`
}

type rpcResponse struct {
	JSONRPC string `json:"jsonrpc"`
	ID      any    `json:"id"`
	Result  any    `json:"result,omitempty"`
	Error   any    `json:"error,omitempty"`
}

func (h *Handler) authenticateAuthor(r *http.Request) (*store.AccountRecord, int, string) {
	authz := strings.TrimSpace(r.Header.Get("Authorization"))
	if authz == "" {
		return nil, http.StatusUnauthorized, "Missing author bearer token"
	}
	parts := strings.SplitN(authz, " ", 2)
	if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
		return nil, http.StatusUnauthorized, "Expected Bearer author token"
	}
	tok := strings.TrimSpace(parts[1])
	if strings.HasPrefix(tok, "bsql_c_") {
		return nil, http.StatusForbidden, "BASTION_FORBIDDEN: consumer credentials (bsql_c_*) cannot access /mcp-author"
	}
	if !strings.HasPrefix(tok, "bsql_a_") {
		return nil, http.StatusUnauthorized, "Invalid author token format"
	}
	acc, err := h.store.AuthenticateAuthorByTokenHash(r.Context(), hash.SHA256Hex([]byte(tok)))
	if err != nil || acc == nil {
		return nil, http.StatusUnauthorized, "Invalid or expired author token"
	}
	return acc, http.StatusOK, ""
}

func (h *Handler) handleGet(w http.ResponseWriter, r *http.Request) {
	if _, status, msg := h.authenticateAuthor(r); status != http.StatusOK {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(": bastion-mcp-author-stream\n\n"))
}

func (h *Handler) handlePost(w http.ResponseWriter, r *http.Request) {
	actor, status, msg := h.authenticateAuthor(r)
	if status != http.StatusOK {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(rpcResponse{
			JSONRPC: "2.0",
			Error: map[string]any{
				"code":    -32001,
				"message": msg,
			},
		})
		return
	}

	raw, err := io.ReadAll(io.LimitReader(r.Body, 2*1024*1024))
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	var req rpcRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(rpcResponse{
			JSONRPC: "2.0",
			Error:   map[string]any{"code": -32700, "message": "Invalid JSON-RPC payload"},
		})
		return
	}

	if strings.HasPrefix(req.Method, "notifications/") && req.ID == nil {
		w.WriteHeader(http.StatusAccepted)
		return
	}

	resp := h.handleRPC(r.Context(), actor, req)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(resp)
}

func (h *Handler) handleRPC(ctx context.Context, actor *store.AccountRecord, req rpcRequest) *rpcResponse {
	switch req.Method {
	case "initialize":
		return &rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": "2025-11-25",
				"capabilities": map[string]any{
					"tools": map[string]any{"listChanged": false},
				},
				"serverInfo": map[string]any{
					"name":    "bastionsql-mcp-author",
					"version": "1.0.0",
				},
			},
		}

	case "ping":
		return &rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{}}

	case "tools/list":
		return &rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{"tools": safeAuthoringTools()},
		}

	case "tools/call":
		toolName, _ := req.Params["name"].(string)
		if forbiddenLifecycleToolPattern.MatchString(toolName) {
			return &rpcResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error: map[string]any{
					"code":    -32003,
					"message": fmt.Sprintf("BASTION_FORBIDDEN: lifecycle action %q requires human approval in Control Plane UI and is disabled on /mcp-author", toolName),
				},
			}
		}
		args, _ := req.Params["arguments"].(map[string]any)
		if args == nil {
			args = map[string]any{}
		}
		res := h.callTool(ctx, actor, toolName, args)
		return &rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: res}

	default:
		return &rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Error:   map[string]any{"code": -32601, "message": fmt.Sprintf("Method %q not found", req.Method)},
		}
	}
}

func (h *Handler) callTool(ctx context.Context, actor *store.AccountRecord, toolName string, args map[string]any) map[string]any {
	switch toolName {
	case "bastion_author_list_datasources":
		list, err := h.store.ListDatasources(ctx)
		if err != nil {
			return authorToolError(err)
		}
		items := make([]map[string]any, 0, len(list))
		for _, d := range list {
			items = append(items, map[string]any{
				"id":          d.ID,
				"name":        d.Name,
				"dialect":     d.Dialect,
				"environment": d.Environment,
				"status":      d.Status,
			})
		}
		return authorToolOK(map[string]any{"datasources": items})

	case "bastion_author_introspect_schema":
		dsID, _ := args["datasourceId"].(string)
		if dsID == "" {
			return authorToolError(berr.New(berr.CodeValidationFailed, "datasourceId is required"))
		}
		schema, err := h.dsRegistry.IntrospectSchema(ctx, dsID)
		if err != nil {
			return authorToolError(err)
		}
		return authorToolOK(schema)

	case "bastion_author_save_draft":
		rawDef, _ := args["definition"]
		defBytes, _ := json.Marshal(rawDef)
		var def contract.APIDefinition
		if err := json.Unmarshal(defBytes, &def); err != nil {
			return authorToolError(berr.New(berr.CodeValidationFailed, "Invalid API definition"))
		}
		apiID, _ := args["apiId"].(string)
		if apiID == "" {
			apiID = def.API.ID
		}
		saved, capIR, err := h.gov.SaveAPIDraft(ctx, actor, governance.ViaMCPAuthor, apiID, def, nil)
		if err != nil {
			return authorToolError(err)
		}
		return authorToolOK(map[string]any{"api": saved, "capability": capIR})

	case "bastion_author_debug_run":
		apiID, _ := args["apiId"].(string)
		env, _ := args["env"].(string)
		if env == "" {
			env = "dev"
		}
		paramsMap, _ := args["params"].(map[string]any)
		var defPtr *contract.APIDefinition
		if rawDef, ok := args["definition"]; ok && rawDef != nil {
			defBytes, _ := json.Marshal(rawDef)
			var def contract.APIDefinition
			if err := json.Unmarshal(defBytes, &def); err == nil {
				defPtr = &def
			}
		}
		res, err := h.execSvc.ExecuteDebug(ctx, engine.DebugRequest{
			ActorID:            actor.ID,
			APIID:              apiID,
			Environment:        env,
			Params:             paramsMap,
			DefinitionOverride: defPtr,
		})
		if err != nil {
			return authorToolError(err)
		}
		return authorToolOK(res)

	case "bastion_author_propose_candidate":
		rawDef, _ := args["definition"]
		defBytes, _ := json.Marshal(rawDef)
		var def contract.APIDefinition
		if err := json.Unmarshal(defBytes, &def); err != nil {
			return authorToolError(berr.New(berr.CodeValidationFailed, "Invalid API definition"))
		}
		apiID, _ := args["apiId"].(string)
		if apiID == "" {
			apiID = def.API.ID
		}
		env, _ := args["env"].(string)
		if env == "" {
			env = "dev"
		}
		cand, risk, err := h.gov.ProposeCandidate(ctx, actor, governance.ViaMCPAuthor, apiID, env, def, nil)
		if err != nil {
			return authorToolError(err)
		}
		return authorToolOK(map[string]any{
			"candidate": cand,
			"risk":      risk,
			"notice":    "Candidate proposed; human reviewer must approve and activate in the Control Plane UI.",
		})

	case "bastion_author_run_acceptance":
		candID, _ := args["candidateId"].(string)
		if candID == "" {
			return authorToolError(berr.New(berr.CodeValidationFailed, "candidateId is required"))
		}
		cand, rep, err := h.gov.RunCandidateAcceptance(ctx, actor, candID)
		if err != nil {
			return authorToolError(err)
		}
		return authorToolOK(map[string]any{"candidate": cand, "acceptance": rep})

	default:
		return authorToolError(berr.New(berr.CodeForbidden, fmt.Sprintf("Unknown or restricted tool %q on /mcp-author", toolName)))
	}
}

func safeAuthoringTools() []map[string]any {
	return []map[string]any{
		{
			"name":        "bastion_author_list_datasources",
			"description": "List registered datasources (redacted; never exposes credentials).",
			"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
		},
		{
			"name":        "bastion_author_introspect_schema",
			"description": "Introspect tables and columns of a registered datasource.",
			"inputSchema": map[string]any{
				"type":     "object",
				"required": []string{"datasourceId"},
				"properties": map[string]any{
					"datasourceId": map[string]any{"type": "string"},
				},
			},
		},
		{
			"name":        "bastion_author_save_draft",
			"description": "Validate, compile, and save an API draft definition without changing active releases.",
			"inputSchema": map[string]any{
				"type":     "object",
				"required": []string{"apiId", "definition"},
				"properties": map[string]any{
					"apiId":      map[string]any{"type": "string"},
					"definition": map[string]any{"type": "object"},
				},
			},
		},
		{
			"name":        "bastion_author_debug_run",
			"description": "Run a read-only sandboxed debug query against an active release or draft definition.",
			"inputSchema": map[string]any{
				"type":     "object",
				"required": []string{"apiId"},
				"properties": map[string]any{
					"apiId":      map[string]any{"type": "string"},
					"env":        map[string]any{"type": "string"},
					"params":     map[string]any{"type": "object"},
					"definition": map[string]any{"type": "object"},
				},
			},
		},
		{
			"name":        "bastion_author_propose_candidate",
			"description": "Propose a release candidate for human review (evaluates ADR-0031 impact & runs acceptance). Cannot approve or activate.",
			"inputSchema": map[string]any{
				"type":     "object",
				"required": []string{"apiId", "definition"},
				"properties": map[string]any{
					"apiId":      map[string]any{"type": "string"},
					"env":        map[string]any{"type": "string"},
					"definition": map[string]any{"type": "object"},
				},
			},
		},
		{
			"name":        "bastion_author_run_acceptance",
			"description": "Execute dual HTTP + MCP acceptance checks against a candidate.",
			"inputSchema": map[string]any{
				"type":     "object",
				"required": []string{"candidateId"},
				"properties": map[string]any{
					"candidateId": map[string]any{"type": "string"},
				},
			},
		},
	}
}

func authorToolOK(data any) map[string]any {
	b, _ := json.MarshalIndent(data, "", "  ")
	return map[string]any{
		"isError": false,
		"content": []map[string]any{
			{"type": "text", "text": string(b)},
		},
		"structuredContent": data,
	}
}

func authorToolError(err error) map[string]any {
	if be, ok := berr.AsBastionError(err); ok {
		b, _ := json.Marshal(be)
		return map[string]any{
			"isError": true,
			"content": []map[string]any{
				{"type": "text", "text": string(b)},
			},
		}
	}
	return map[string]any{
		"isError": true,
		"content": []map[string]any{
			{"type": "text", "text": err.Error()},
		},
	}
}
