package mcpauthor

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcptransport"
	"github.com/go-chi/chi/v5"
	"github.com/google/jsonschema-go/jsonschema"
	"github.com/modelcontextprotocol/go-sdk/mcp"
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

// SetVersion sets the build version reported in serverInfo.
func (h *Handler) SetVersion(v string) { h.version = v }

// Mount serves /mcp-author: author-token authentication, then the official
// MCP SDK over the stateless Streamable HTTP transport.
func (h *Handler) Mount(r chi.Router) {
	srv := h.newServer()
	sdk := mcptransport.NewHTTPHandler(func(r *http.Request) *mcp.Server {
		if actorFromContext(r.Context()) == nil {
			return nil
		}
		return srv
	}, nil)
	r.Handle("/mcp-author", http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		actor, err := h.authenticateAuthor(req)
		if err != nil {
			mcptransport.WriteFailure(w, req, err)
			return
		}
		sdk.ServeHTTP(w, req.WithContext(context.WithValue(req.Context(), actorCtxKey{}, actor)))
	}))
}

type actorCtxKey struct{}

const authorInstructions = "BastionSQL authoring tools let an agent draft, debug and propose SQL API changes on behalf of " +
	"its author account. They never approve, activate or roll back releases; a human reviewer does that in the " +
	"Control Plane. Typical flow: list_datasources, introspect_schema, save_draft, debug_run, propose_candidate, run_acceptance."

func actorFromContext(ctx context.Context) *store.AccountRecord {
	a, _ := ctx.Value(actorCtxKey{}).(*store.AccountRecord)
	return a
}

// newServer builds the /mcp-author server once; every request shares it.
// The tools are the same for every author, and the SDK derives each handler
// context of a stateless request from that request's context, so the actor
// and trace values set in Mount are read from ctx rather than captured here.
func (h *Handler) newServer() *mcp.Server {
	srv := mcptransport.NewServer("bastionsql-authoring-mcp", h.version, authorInstructions, mcptransport.Features{Prompts: true})
	srv.AddPrompt(draftPrompt, draftPromptHandler)
	registered := make(map[string]bool, len(safeAuthoringTools))
	for _, t := range safeAuthoringTools {
		name := t.Name
		registered[name] = true
		srv.AddTool(t, mcptransport.SharedToolHandler(false, func(ctx context.Context, args map[string]any) map[string]any {
			actor := actorFromContext(ctx)
			if actor == nil {
				return mcptransport.ToolError(ctx, berr.New(berr.CodeUnauthenticated, "Missing or invalid author bearer token"), false)
			}
			mcptransport.Progress(ctx, 1, 3, "started")
			defer mcptransport.Progress(ctx, 3, 3, "done")
			return h.callTool(ctx, actor, name, args)
		}))
	}
	// Calls to anything else (in particular approve/activate/rollback) are
	// answered with an in-band BASTION_FORBIDDEN result, not a bare
	// "unknown tool" protocol error, so the agent learns why.
	srv.AddReceivingMiddleware(func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
			if method == "tools/call" {
				if p, ok := req.GetParams().(*mcp.CallToolParamsRaw); ok && !registered[p.Name] {
					return mcptransport.CallToolResult(mcptransport.ToolError(ctx, forbiddenToolError(p.Name), false)), nil
				}
			}
			return next(ctx, method, req)
		}
	})
	return srv
}

func forbiddenToolError(name string) error {
	if forbiddenLifecycleToolPattern.MatchString(name) {
		return berr.New(berr.CodeForbidden, fmt.Sprintf("Tool %q performs release approval, activation, or rollback and is permanently forbidden on /mcp-author (Human-in-the-Loop ADR-0030)", name))
	}
	return berr.New(berr.CodeForbidden, fmt.Sprintf("Unknown or restricted tool %q on /mcp-author", name))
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

func (h *Handler) callTool(ctx context.Context, actor *store.AccountRecord, toolName string, args map[string]any) (toolResult map[string]any) {
	ctx, endSpan := mcptransport.StartToolSpan(ctx, "author", toolName)
	defer func() { endSpan(toolResult) }()
	toolErr := func(err error) map[string]any { return mcptransport.ToolError(ctx, err, false) }
	str := func(k string) string { s, _ := args[k].(string); return s }
	switch toolName {
	case "bastion_author_list_datasources":
		if h.gov == nil || !h.gov.HasPermission(ctx, actor, rbac.PermAPIRead) {
			return toolErr(berr.New(berr.CodeForbidden, "Account does not have api:read permission"))
		}
		mcptransport.Progress(ctx, 2, 3, "listing datasources")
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
		dsID := str("datasourceId")
		if dsID == "" {
			return toolErr(berr.New(berr.CodeValidationFailed, "datasourceId is required"))
		}
		mcptransport.Progress(ctx, 2, 3, "introspecting schema")
		schema, err := h.dsRegistry.IntrospectSchema(ctx, dsID)
		if err != nil {
			return toolErr(err)
		}
		return mcptransport.ToolOK(schema)
	case "bastion_author_save_draft":
		def, err := decodeDefinition(args["definition"])
		if err != nil {
			return toolErr(err)
		}
		mcptransport.Progress(ctx, 2, 3, "compiling and saving draft")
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
		mcptransport.Progress(ctx, 2, 3, "running debug query")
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
		mcptransport.Progress(ctx, 2, 3, "running impact analysis and acceptance checks")
		cand, risk, err := h.gov.ProposeCandidate(ctx, actor, governance.ViaMCPAuthor, text.FirstNonEmpty(str("apiId"), def.API.ID), text.FirstNonEmpty(str("env"), "dev"), def, nil)
		if err != nil {
			return toolErr(err)
		}
		return mcptransport.ToolOK(map[string]any{"candidate": cand, "risk": risk, "notice": "Candidate proposed; human reviewer must approve and activate in the Control Plane UI."})
	case "bastion_author_run_acceptance":
		candID := str("candidateId")
		if candID == "" {
			return toolErr(berr.New(berr.CodeValidationFailed, "candidateId is required"))
		}
		mcptransport.Progress(ctx, 2, 3, "running acceptance checks")
		cand, rep, err := h.gov.RunCandidateAcceptance(ctx, actor, candID)
		if err != nil {
			return toolErr(err)
		}
		return mcptransport.ToolOK(map[string]any{"candidate": cand, "acceptance": rep})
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

// definitionSchema is the JSON Schema of contract.APIDefinition, so agents
// see the real field names and types instead of a bare object.
var definitionSchema = func() any {
	sch, err := jsonschema.For[contract.APIDefinition](nil)
	if err != nil {
		return map[string]any{"type": "object", "description": "BastionSQL API definition (api, sql, params, fields)."}
	}
	sch.Description = "BastionSQL API definition: api metadata, sql, params and response fields."
	return sch
}()

// safeAuthoringTools are built once and shared by every request; they must
// not be mutated.
var safeAuthoringTools = func() []*mcp.Tool {
	tool := func(name, title, desc string, req []string, props map[string]any, ann *mcp.ToolAnnotations) *mcp.Tool {
		s := map[string]any{"type": "object", "properties": props}
		if len(req) > 0 {
			s["required"] = req
		}
		ann.Title = title
		return &mcp.Tool{Name: name, Title: title, Description: desc, InputSchema: s, Annotations: ann}
	}
	str := func(desc string) map[string]any { return map[string]any{"type": "string", "description": desc} }
	params := map[string]any{"type": "object", "description": "Sample parameter values for the debug run."}
	apiID := str("API identifier, e.g. \"commerce-orders\".")
	env := str("Target environment; defaults to dev.")
	closed := mcptransport.BoolPtr(false)
	readOnly := func() *mcp.ToolAnnotations {
		return &mcp.ToolAnnotations{ReadOnlyHint: true, IdempotentHint: true, OpenWorldHint: closed}
	}
	writes := func(idempotent bool) *mcp.ToolAnnotations {
		return &mcp.ToolAnnotations{ReadOnlyHint: false, DestructiveHint: closed, IdempotentHint: idempotent, OpenWorldHint: closed}
	}
	return []*mcp.Tool{
		tool("bastion_author_list_datasources", "List datasources", "List registered datasources with id, dialect, environment and status. Credentials are never returned.", nil, map[string]any{}, readOnly()),
		tool("bastion_author_introspect_schema", "Introspect schema", "List tables and columns of one registered datasource, to write SQL against real names.", []string{"datasourceId"}, map[string]any{"datasourceId": str("id from bastion_author_list_datasources.")}, readOnly()),
		tool("bastion_author_save_draft", "Save draft", "Validate, compile and save an API draft. Active releases are not changed. Saving the same definition again is a no-op update.", []string{"apiId", "definition"}, map[string]any{"apiId": apiID, "definition": definitionSchema}, writes(true)),
		tool("bastion_author_debug_run", "Debug run", "Run a read-only, sandboxed debug query against the active release or a draft definition and return sample rows and timing.", []string{"apiId"}, map[string]any{"apiId": apiID, "env": env, "params": params, "definition": definitionSchema}, readOnly()),
		tool("bastion_author_propose_candidate", "Propose candidate", "Propose a release candidate for human review. Runs impact analysis and acceptance checks. It cannot approve or activate; a reviewer does that in the Control Plane.", []string{"apiId", "definition"}, map[string]any{"apiId": apiID, "env": env, "definition": definitionSchema}, writes(false)),
		tool("bastion_author_run_acceptance", "Run acceptance", "Run the dual HTTP + MCP acceptance checks against a candidate and return the report.", []string{"candidateId"}, map[string]any{"candidateId": str("Candidate id returned by bastion_author_propose_candidate.")}, writes(true)),
	}
}()
