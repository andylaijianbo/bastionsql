package mcpauthor

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"

	"github.com/andylaijianbo/bastionsql/internal/contract"
	"github.com/andylaijianbo/bastionsql/internal/engine"
	"github.com/andylaijianbo/bastionsql/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/internal/governance"
	"github.com/andylaijianbo/bastionsql/internal/kernel/authn"
	berr "github.com/andylaijianbo/bastionsql/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/andylaijianbo/bastionsql/internal/surface/httpx"
	"github.com/andylaijianbo/bastionsql/internal/surface/mcptransport"
	"github.com/go-chi/chi/v5"
)

var forbiddenLifecycleToolPattern = regexp.MustCompile(`(?i)(approve|reject|activate|rollback|publish|delete_release)`)

type schemaReader interface {
	IntrospectSchema(context.Context, string) (datasource.SchemaResult, error)
}

type Handler struct {
	store      store.Store
	gov        *governance.Service
	execSvc    *engine.ExecutionService
	dsRegistry schemaReader
	version    string
}

func NewHandler(st store.Store, gov *governance.Service, execSvc *engine.ExecutionService, dsRegistry schemaReader) *Handler {
	return &Handler{store: st, gov: gov, execSvc: execSvc, dsRegistry: dsRegistry}
}

// SetVersion sets the build version reported in initialize's serverInfo.
func (h *Handler) SetVersion(v string) { h.version = v }
func (h *Handler) Mount(r chi.Router) {
	r.Post("/mcp-author", h.handlePost)
	r.Get("/mcp-author", h.handleGet)
}

func (h *Handler) authenticateAuthor(r *http.Request) (*store.AccountRecord, error) {
	tok := httpx.ExtractBearerToken(r)
	if tok == "" {
		return nil, berr.New(berr.CodeUnauthenticated, "Missing or invalid author bearer token")
	}
	if authn.IsConsumerToken(tok) {
		return nil, berr.New(berr.CodeForbidden, "consumer credentials (bsql_c_*) cannot access /mcp-author")
	}
	if !authn.IsAuthorToken(tok) {
		return nil, berr.New(berr.CodeUnauthenticated, "Invalid author token format")
	}
	acc, err := h.store.AuthenticateAuthorByTokenHash(r.Context(), authn.HashToken(tok))
	if err != nil {
		return nil, berr.New(berr.CodeExecutionFailed, "Failed to authenticate author token").WithCause(err)
	}
	if acc == nil {
		return nil, berr.New(berr.CodeUnauthenticated, "Invalid or expired author token")
	}
	if !acc.IsActive() {
		return nil, berr.New(berr.CodeForbidden, "Author account is inactive")
	}
	return acc, nil
}

func (h *Handler) handleGet(w http.ResponseWriter, r *http.Request) {
	if _, err := h.authenticateAuthor(r); err != nil {
		mcptransport.WriteFailure(w, r, err)
		return
	}
	mcptransport.WriteSSEStub(w, "bastion-mcp-author-stream")
}

func (h *Handler) handlePost(w http.ResponseWriter, r *http.Request) {
	actor, err := h.authenticateAuthor(r)
	if err != nil {
		mcptransport.WriteFailure(w, r, err)
		return
	}
	req, ok := mcptransport.ReadRequest(w, r)
	if !ok {
		return
	}
	mcptransport.WriteResponse(w, r, h.handleRPC(r.Context(), actor, req))
}

func (h *Handler) handleRPC(ctx context.Context, actor *store.AccountRecord, req mcptransport.Request) *mcptransport.Response {
	switch req.Method {
	case "notifications/initialized":
		return nil
	case "initialize":
		pv, _ := req.Params["protocolVersion"].(string)
		return &mcptransport.Response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{
			"protocolVersion": mcptransport.NegotiateVersion(pv), "serverInfo": mcptransport.ServerInfo("bastionsql-authoring-mcp", h.version), "capabilities": map[string]any{"tools": map[string]any{"listChanged": false}},
		}}
	case "ping":
		return &mcptransport.Response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{}}
	case "tools/list":
		return &mcptransport.Response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{"tools": safeAuthoringTools()}}
	case "tools/call":
		name, _ := req.Params["name"].(string)
		if forbiddenLifecycleToolPattern.MatchString(name) {
			return &mcptransport.Response{JSONRPC: "2.0", ID: req.ID, Result: mcptransport.ToolError(ctx, berr.New(berr.CodeForbidden, fmt.Sprintf("Tool %q performs release approval, activation, or rollback and is permanently forbidden on /mcp-author (Human-in-the-Loop ADR-0030)", name)), false)}
		}
		args, _ := req.Params["arguments"].(map[string]any)
		if args == nil {
			args = map[string]any{}
		}
		return &mcptransport.Response{JSONRPC: "2.0", ID: req.ID, Result: h.callTool(ctx, actor, name, args)}
	default:
		return mcptransport.ErrorResponse(req.ID, -32601, fmt.Sprintf("Method %q not found on /mcp-author", req.Method))
	}
}

func (h *Handler) callTool(ctx context.Context, actor *store.AccountRecord, toolName string, args map[string]any) map[string]any {
	toolErr := func(err error) map[string]any { return mcptransport.ToolError(ctx, err, false) }
	str := func(k string) string { s, _ := args[k].(string); return s }
	switch toolName {
	case "bastion_author_list_datasources":
		if h.gov == nil || !h.gov.HasPermission(ctx, actor, rbac.PermAPIRead) {
			return toolErr(berr.New(berr.CodeForbidden, "Account does not have api:read permission"))
		}
		list, err := h.store.ListDatasources(ctx)
		if err != nil {
			return toolErr(err)
		}
		items := make([]map[string]any, len(list))
		for i, d := range list {
			items[i] = map[string]any{"id": d.ID, "name": d.Name, "dialect": d.Dialect, "environment": d.Environment, "status": d.Status}
		}
		return mcptransport.ToolOK(map[string]any{"datasources": items})
	case "bastion_author_introspect_schema":
		if h.gov == nil || !h.gov.HasPermission(ctx, actor, rbac.PermAPIEdit) {
			return toolErr(berr.New(berr.CodeForbidden, "Account does not have api:edit permission"))
		}
		if dsID := str("datasourceId"); dsID == "" {
			return toolErr(berr.New(berr.CodeValidationFailed, "datasourceId is required"))
		} else if schema, err := h.dsRegistry.IntrospectSchema(ctx, dsID); err != nil {
			return toolErr(err)
		} else {
			return mcptransport.ToolOK(schema)
		}
	case "bastion_author_save_draft":
		def, err := decodeDefinition(args["definition"])
		if err != nil {
			return toolErr(err)
		}
		saved, capIR, err := h.gov.SaveAPIDraft(ctx, actor, governance.ViaMCPAuthor, text.FirstNonEmpty(str("apiId"), def.API.ID), def, nil)
		if err != nil {
			return toolErr(err)
		}
		return mcptransport.ToolOK(map[string]any{"api": saved, "capability": capIR})
	case "bastion_author_debug_run":
		if h.gov == nil || !h.gov.HasPermission(ctx, actor, rbac.PermAPIEdit) {
			return toolErr(berr.New(berr.CodeForbidden, "Account does not have api:edit permission"))
		}
		var defPtr *contract.APIDefinition
		if raw := args["definition"]; raw != nil {
			def, err := decodeDefinition(raw)
			if err != nil {
				return toolErr(err)
			}
			defPtr = &def
		}
		p, _ := args["params"].(map[string]any)
		res, err := h.execSvc.ExecuteDebug(ctx, engine.DebugRequest{ActorID: actor.ID, APIID: str("apiId"), Environment: text.FirstNonEmpty(str("env"), "dev"), Params: p, DefinitionOverride: defPtr})
		if err != nil {
			return toolErr(err)
		}
		return mcptransport.ToolOK(res)
	case "bastion_author_propose_candidate":
		def, err := decodeDefinition(args["definition"])
		if err != nil {
			return toolErr(err)
		}
		cand, risk, err := h.gov.ProposeCandidate(ctx, actor, governance.ViaMCPAuthor, text.FirstNonEmpty(str("apiId"), def.API.ID), text.FirstNonEmpty(str("env"), "dev"), def, nil)
		if err != nil {
			return toolErr(err)
		}
		return mcptransport.ToolOK(map[string]any{"candidate": cand, "risk": risk, "notice": "Candidate proposed; human reviewer must approve and activate in the Control Plane UI."})
	case "bastion_author_run_acceptance":
		if candID := str("candidateId"); candID == "" {
			return toolErr(berr.New(berr.CodeValidationFailed, "candidateId is required"))
		} else if cand, rep, err := h.gov.RunCandidateAcceptance(ctx, actor, candID); err != nil {
			return toolErr(err)
		} else {
			return mcptransport.ToolOK(map[string]any{"candidate": cand, "acceptance": rep})
		}
	default:
		return toolErr(berr.New(berr.CodeForbidden, fmt.Sprintf("Unknown or restricted tool %q on /mcp-author", toolName)))
	}
}

func decodeDefinition(raw any) (contract.APIDefinition, error) {
	b, err := json.Marshal(raw)
	if err != nil {
		return contract.APIDefinition{}, berr.New(berr.CodeValidationFailed, "Invalid API definition")
	}
	var def contract.APIDefinition
	if json.Unmarshal(b, &def) != nil {
		return contract.APIDefinition{}, berr.New(berr.CodeValidationFailed, "Invalid API definition")
	}
	return def, nil
}

func safeAuthoringTools() []map[string]any {
	tool := func(name, desc string, req []string, props map[string]any) map[string]any {
		s := map[string]any{"type": "object", "properties": props}
		if len(req) > 0 {
			s["required"] = req
		}
		return map[string]any{"name": name, "description": desc, "inputSchema": s}
	}
	str, obj := map[string]any{"type": "string"}, map[string]any{"type": "object"}
	return []map[string]any{
		tool("bastion_author_list_datasources", "List registered datasources (redacted; never exposes credentials).", nil, map[string]any{}),
		tool("bastion_author_introspect_schema", "Introspect tables and columns of a registered datasource.", []string{"datasourceId"}, map[string]any{"datasourceId": str}),
		tool("bastion_author_save_draft", "Validate, compile, and save an API draft definition without changing active releases.", []string{"apiId", "definition"}, map[string]any{"apiId": str, "definition": obj}),
		tool("bastion_author_debug_run", "Run a read-only sandboxed debug query against an active release or draft definition.", []string{"apiId"}, map[string]any{"apiId": str, "env": str, "params": obj, "definition": obj}),
		tool("bastion_author_propose_candidate", "Propose a release candidate for human review (evaluates ADR-0031 impact & runs acceptance). Cannot approve or activate.", []string{"apiId", "definition"}, map[string]any{"apiId": str, "env": str, "definition": obj}),
		tool("bastion_author_run_acceptance", "Execute dual HTTP + MCP acceptance checks against a candidate.", []string{"candidateId"}, map[string]any{"candidateId": str}),
	}
}
