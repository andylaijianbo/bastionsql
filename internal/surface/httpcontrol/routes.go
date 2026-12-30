package httpcontrol

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/ratelimit"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/bundle"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
	"github.com/go-chi/chi/v5"
)

const (
	sessionCookieName = "bastion_session"
	maxPendingDevices = 1024
)

type SystemInfoProvider interface {
	Role() string
	Mode() string
	WasmWarmupMs() int64
	SchemaVersion() string
	DataPlaneURL() string
}

// Author routes manage connections and inspect schemas. SQL runs via ExecutionService.
type datasourceAdmin interface {
	Evict(string)
	IntrospectSchema(context.Context, string) (datasource.SchemaResult, error)
	TestConnection(context.Context, string) datasource.ConnectionTestResult
	ValidateHost(string) error
}

type Handler struct {
	store             store.Store
	gov               *governance.Service
	execSvc           *engine.ExecutionService
	dsRegistry        datasourceAdmin
	sysInfo           SystemInfoProvider
	webhookDisp       *governance.WebhookDispatcher
	loginLimiter      *ratelimit.Limiter
	trustProxy        bool
	oauthBaseOverride string
	oidc              *oidcLoginState
	scim              *scimState
	closeOnce         sync.Once
	closeCh           chan struct{}
}

func (h *Handler) flushInvocations(r *http.Request) error {
	if h.execSvc != nil {
		if err := h.execSvc.FlushInvocations(r.Context()); err != nil {
			return berr.New(berr.CodeTimeout, "Invocation history refresh interrupted. Recent records may be delayed.").WithCause(err)
		}
	}
	return nil
}

func (h *Handler) SetWebhookDispatcher(d *governance.WebhookDispatcher) { h.webhookDisp = d }
func (h *Handler) SetTrustProxy(trust bool)                             { h.trustProxy = trust }

// SetOAuthBaseURL sets the configured issuer origin (BASTION_CONTROL_PLANE_URL
// or BASTION_PUBLIC_BASE_URL) used for OAuth issuer and resource URLs.
func (h *Handler) SetOAuthBaseURL(u string) {
	h.oauthBaseOverride = strings.TrimRight(strings.TrimSpace(u), "/")
}
func (h *Handler) Close() {
	if h == nil || h.closeCh == nil {
		return
	}
	h.closeOnce.Do(func() { close(h.closeCh) })
}

func NewHandler(st store.Store, gov *governance.Service, execSvc *engine.ExecutionService, dsRegistry datasourceAdmin, sysInfo SystemInfoProvider, optLimiter ...*ratelimit.Limiter) *Handler {
	lim := ratelimit.NewLimiter(nil)
	if len(optLimiter) > 0 && optLimiter[0] != nil {
		lim = optLimiter[0]
	}
	return &Handler{store: st, gov: gov, execSvc: execSvc, dsRegistry: dsRegistry, sysInfo: sysInfo, loginLimiter: lim, oidc: newOIDCLoginState(), scim: newSCIMState(), closeCh: make(chan struct{})}
}

type actorCtxKey struct{}

// decodeBody reads an optional JSON request body. An empty body is an empty
// request; malformed JSON is the client's error (400), not a server failure.
// Oversized bodies keep their *http.MaxBytesError so WriteError returns 413.
func decodeBody(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	err := httpx.DecodeJSON(w, r, maxBytes, dst)
	var tooLarge *http.MaxBytesError
	switch {
	case err == nil, errors.Is(err, io.EOF):
		return nil
	case errors.As(err, &tooLarge):
		return err
	default:
		return berr.New(berr.CodeValidationFailed, "Request body must be a JSON object").WithCause(err)
	}
}

// success describes the HTTP success response of a JSON endpoint. The zero
// value is 200 OK with no Location header, which is what every /api/v1
// endpoint returns.
type success struct {
	status   int
	location func(r *http.Request, res any) string
}

// created is the /api/v2 success response of an endpoint that creates a
// resource: 201 Created, with a Location header when loc can name the new
// resource's canonical GET URL (loc may be nil or return "").
func created(loc func(r *http.Request, res any) string) success {
	return success{status: http.StatusCreated, location: loc}
}

// write sends the success response for res.
func (s success) write(w http.ResponseWriter, r *http.Request, res any) {
	status := s.status
	if status == 0 {
		status = http.StatusOK
	}
	if s.location != nil && status == http.StatusCreated {
		if loc := s.location(r, res); loc != "" {
			w.Header().Set("Location", loc)
		}
	}
	httpx.WriteJSON(w, status, res)
}

// runJSON decodes the request body into Req (unless maxBytes < 0) and writes
// fn's result.
func runJSON[Req any](w http.ResponseWriter, r *http.Request, actor *store.AccountRecord, ok success, maxBytes int64, fn func(*http.Request, *store.AccountRecord, Req) (any, error)) {
	var req Req
	if maxBytes >= 0 {
		if err := decodeBody(w, r, maxBytes, &req); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
	}
	res, err := fn(r, actor, req)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	ok.write(w, r, res)
}

func jsonEP[Req any](h *Handler, perm func(*store.AccountRecord) bool, denyMsg string, maxBytes int64, fn func(*http.Request, *store.AccountRecord, Req) (any, error)) http.HandlerFunc {
	return jsonEPAs(h, success{}, perm, denyMsg, maxBytes, fn)
}

// jsonEPAs is jsonEP with an explicit success response.
func jsonEPAs[Req any](h *Handler, ok success, perm func(*store.AccountRecord) bool, denyMsg string, maxBytes int64, fn func(*http.Request, *store.AccountRecord, Req) (any, error)) http.HandlerFunc {
	return h.requireActor(func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
		if perm != nil && !perm(actor) {
			httpx.WriteError(w, r, berr.New(berr.CodeForbidden, denyMsg))
			return
		}
		runJSON(w, r, actor, ok, maxBytes, fn)
	})
}

func jsonPermEP[Req any](h *Handler, permKey, denyMsg string, maxBytes int64, fn func(*http.Request, *store.AccountRecord, Req) (any, error)) http.HandlerFunc {
	return jsonPermEPAs(h, success{}, permKey, denyMsg, maxBytes, fn)
}

// jsonPermEPAs is jsonPermEP with an explicit success response.
func jsonPermEPAs[Req any](h *Handler, ok success, permKey, denyMsg string, maxBytes int64, fn func(*http.Request, *store.AccountRecord, Req) (any, error)) http.HandlerFunc {
	return h.requireActor(func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
		allowed := governance.CanManageIAM(actor)
		if h.gov != nil {
			allowed = h.gov.HasPermission(r.Context(), actor, permKey)
		}
		if !allowed {
			httpx.WriteError(w, r, berr.New(berr.CodeForbidden, denyMsg))
			return
		}
		runJSON(w, r, actor, ok, maxBytes, fn)
	})
}

// apiLocation names the API a v2 POST /apis created. The response body carries
// the saved record under "api".
func apiLocation(_ *http.Request, res any) string {
	body, _ := res.(map[string]any)
	saved, _ := body["api"].(*store.APIRecord)
	if saved == nil || saved.ID == "" {
		return ""
	}
	return "/api/v2/apis/" + url.PathEscape(saved.ID)
}

// tokensLocation names the token collection a v2 POST /accounts/{id}/tokens
// added to. Tokens have no per-token GET, so the collection is the canonical URL.
func tokensLocation(r *http.Request, _ any) string {
	return "/api/v2/accounts/" + url.PathEscape(chi.URLParam(r, "id")) + "/tokens"
}

func (h *Handler) accountPayload(ctx context.Context, a *store.AccountRecord) map[string]any {
	dto := accountDTO(a)
	if h.gov != nil {
		dto["permissions"] = h.gov.EffectivePermissions(ctx, a)
	}
	return dto
}

func (h *Handler) hasAnyPerm(ctx context.Context, actor *store.AccountRecord, perms ...string) bool {
	if h.gov == nil {
		return governance.CanManageIAM(actor)
	}
	for _, p := range perms {
		if h.gov.HasPermission(ctx, actor, p) {
			return true
		}
	}
	return false
}

func (h *Handler) requireAnyPerm(denyMsg string, fn http.HandlerFunc, perms ...string) http.HandlerFunc {
	return h.requireAnyPermActor(denyMsg, func(w http.ResponseWriter, r *http.Request, _ *store.AccountRecord) { fn(w, r) }, perms...)
}

// requireAnyPermActor is requireAnyPerm for handlers whose response depends on
// the caller's permissions (for example, field-level definition redaction).
func (h *Handler) requireAnyPermActor(denyMsg string, fn func(http.ResponseWriter, *http.Request, *store.AccountRecord), perms ...string) http.HandlerFunc {
	return h.requireActor(func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
		if !h.hasAnyPerm(r.Context(), actor, perms...) {
			httpx.WriteError(w, r, berr.New(berr.CodeForbidden, denyMsg))
			return
		}
		fn(w, r, actor)
	})
}

func writeRes(w http.ResponseWriter, r *http.Request, payload any, err error) {
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, payload)
}

func (h *Handler) Mount(r chi.Router) {
	h.mountSCIM(r)
	r.Post("/auth/login", h.handleLogin)
	r.Post("/auth/logout", h.handleLogout)
	r.Get("/auth/session", h.handleSession)
	r.Get("/.well-known/oauth-protected-resource", h.handleProtectedResourceMetadata)
	r.Get("/.well-known/oauth-protected-resource/mcp", h.handleProtectedResourceMetadata)
	r.Get("/.well-known/oauth-authorization-server", h.handleAuthorizationServerMetadata)
	r.Post("/oauth/register", h.handleOAuthRegister)
	r.Get("/oauth/authorize", h.handleOAuthAuthorize)
	r.Post("/oauth/authorize", h.handleOAuthAuthorizeDecision)
	r.Post("/oauth/token", h.handleOAuthToken)
	r.Post("/oauth/revoke", h.handleOAuthRevoke)
	r.Get("/auth/oidc/config", h.handleOIDCConfig)
	r.Get("/auth/oidc/start", h.handleOIDCStart)
	r.Get("/auth/oidc/callback", h.handleOIDCCallback)
	r.Post("/auth/device/start", h.handleDeviceStart)
	r.Post("/auth/device/token", h.handleDeviceToken)
	r.Post("/auth/device/approve", jsonEP(h, nil, "", 0, func(r *http.Request, acc *store.AccountRecord, body struct {
		UserCode string `json:"userCode"`
		Approve  *bool  `json:"approve"`
	}) (any, error) {
		return h.approveDevice(r.Context(), acc, body.UserCode, body.Approve == nil || *body.Approve)
	}))

	// /api/v1 is the original contract; /api/v2 serves the same handlers with
	// consistent route names and 201 Created for creates (docs/guides/control-api-v2.md).
	for _, v := range []struct {
		prefix string
		v2     bool
	}{{"/api/v1", false}, {"/api/v2", true}} {
		r.Route(v.prefix, func(api chi.Router) {
			api.Use(h.controlAuthMiddleware)
			h.mountControlAPI(api, v.v2)
		})
	}
}

// mountControlAPI registers the control-plane API. v2 selects the /api/v2
// contract: creates answer 201 Created and the two v1 routes outside the
// resource-first naming (iam/accounts/{id}/revoke-sessions, author-tokens/{id})
// move under /accounts/{id}.
func (h *Handler) mountControlAPI(api chi.Router, v2 bool) {
	mk := success{}
	apiMk := mk
	tokenMk := mk
	if v2 {
		mk = created(nil)
		apiMk = created(apiLocation)
		tokenMk = created(tokensLocation)
	}
	h.mountWorkbench(api, mk)
	api.Get("/system/info", h.requireAnyPerm("api:read permission required", h.handleSystemInfo, rbac.PermAPIRead))
	api.Get("/whoami", h.requireActor(func(w http.ResponseWriter, r *http.Request, a *store.AccountRecord) {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"account": h.accountPayload(r.Context(), a)})
	}))
	api.Get("/datasources", h.requireAnyPerm("datasource:manage or api:edit permission required to list datasources", h.handleListDatasources, rbac.PermDatasourceManage, rbac.PermAPIEdit, rbac.PermAPIApprove))
	api.Post("/datasources", jsonPermEPAs(h, mk, rbac.PermDatasourceManage, "datasource:manage permission required", 0, h.upsertDatasource))
	api.Post("/datasources/{id}/test", h.requireAnyPerm("datasource:manage or api:edit permission required to test datasources", func(w http.ResponseWriter, r *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, h.dsRegistry.TestConnection(r.Context(), chi.URLParam(r, "id")))
	}, rbac.PermDatasourceManage, rbac.PermAPIEdit, rbac.PermAPIApprove))
	api.Get("/datasources/{id}/schema", h.requireAnyPerm("datasource:manage or api:edit permission required to introspect schema", func(w http.ResponseWriter, r *http.Request) {
		res, err := h.dsRegistry.IntrospectSchema(r.Context(), chi.URLParam(r, "id"))
		writeRes(w, r, res, err)
	}, rbac.PermDatasourceManage, rbac.PermAPIEdit, rbac.PermAPIApprove))

	api.Get("/apis", h.requireAnyPermActor("api:read permission required", h.handleListAPIs, rbac.PermAPIRead))
	api.Post("/apis", jsonEPAs(h, apiMk, nil, "", 0, func(r *http.Request, actor *store.AccountRecord, req struct {
		ID              string                      `json:"id"`
		CreateOnly      bool                        `json:"createOnly"`
		Definition      contract.APIDefinition      `json:"definition"`
		AcceptanceCases []governance.AcceptanceCase `json:"acceptanceCases"`
	}) (any, error) {
		save := h.gov.SaveAPIDraft
		if req.CreateOnly {
			save = h.gov.CreateAPIDraft
		}
		saved, ir, err := save(r.Context(), actor, governance.ViaHTTP, text.FirstNonEmpty(req.ID, req.Definition.API.ID), req.Definition, req.AcceptanceCases)
		return map[string]any{"api": saved, "capability": ir}, err
	}))
	api.Get("/apis/{id}", h.requireAnyPermActor("api:read permission required", func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
		h.handleGetAPI(w, r, actor)
	}, rbac.PermAPIRead))
	api.Post("/apis/{id}/lock", jsonEP(h, nil, "", -1, func(r *http.Request, a *store.AccountRecord, _ struct{}) (any, error) {
		return h.gov.AcquireEditLock(r.Context(), a, chi.URLParam(r, "id"))
	}))
	api.Delete("/apis/{id}/lock", jsonPermEP(h, rbac.PermAPIEdit, "api:edit permission required to release edit locks", -1, func(r *http.Request, a *store.AccountRecord, _ struct{}) (any, error) {
		return map[string]any{"ok": true}, h.gov.ReleaseEditLock(r.Context(), a, chi.URLParam(r, "id"))
	}))
	api.Post("/apis/{id}/debug-run", jsonPermEP(h, rbac.PermAPIEdit, "api:edit permission required to execute debug runs", 0, func(r *http.Request, actor *store.AccountRecord, req struct {
		Environment, Env string
		Params           map[string]any          `json:"params"`
		Fields           []string                `json:"fields"`
		MaxRows          int                     `json:"maxRows"`
		TimeoutMs        int                     `json:"timeoutMs"`
		Definition       *contract.APIDefinition `json:"definition"`
	}) (any, error) {
		return h.execSvc.ExecuteDebug(r.Context(), engine.DebugRequest{
			ActorID: actor.ID, APIID: chi.URLParam(r, "id"), Environment: environment.Normalize(text.FirstNonEmpty(req.Environment, req.Env, environment.Dev)),
			Params: req.Params, RequestedFields: req.Fields, MaxRows: req.MaxRows, TimeoutMs: req.TimeoutMs, DefinitionOverride: req.Definition,
		})
	}))
	api.Get("/apis/{id}/releases", h.requireAnyPermActor("api:read permission required", func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
		items, err := h.store.ListReleases(r.Context(), chi.URLParam(r, "id"), r.URL.Query().Get("env"))
		if err == nil && !h.canInspectDefinitions(r.Context(), actor) {
			items = redactReleaseDefinitions(items)
		}
		writeList(w, r, items, err)
	}, rbac.PermAPIRead))
	api.Post("/apis/{id}/cache/purge", jsonPermEP(h, rbac.PermAPIEdit, "api:edit permission required to purge API cache", -1, func(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
		apiID := chi.URLParam(r, "id")
		purged := 0
		if h.execSvc != nil {
			purged = h.execSvc.Catalog().PurgeResponses(apiID)
		}
		audit.Record(r.Context(), h.store, audit.Event{ActorID: actor.ID, Action: "api.cache_purged", ResourceType: "api", ResourceID: apiID, Summary: fmt.Sprintf("Purged %d cached responses for %s", purged, apiID)})
		return map[string]any{"purged": purged, "apiId": apiID}, nil
	}))
	api.Post("/apis/{id}/acceptance-cases", jsonEP(h, nil, "", 0, func(r *http.Request, actor *store.AccountRecord, req governance.SandboxCase) (any, error) {
		return map[string]bool{"saved": true}, h.gov.SaveSandboxCase(r.Context(), actor, chi.URLParam(r, "id"), req)
	}))
	api.Post("/apis/{id}/promotions", jsonEP(h, nil, "", 0, func(r *http.Request, actor *store.AccountRecord, req governance.PromotionRequest) (any, error) {
		cand, risk, err := h.gov.PromoteToProduction(r.Context(), actor, chi.URLParam(r, "id"), req)
		return map[string]any{"candidate": cand, "risk": risk}, err
	}))
	api.Post("/apis/{id}/rollback", jsonEP(h, nil, "", 0, func(r *http.Request, a *store.AccountRecord, b struct {
		TargetVersion int    `json:"targetVersion"`
		Environment   string `json:"environment"`
	}) (any, error) {
		rel, err := h.gov.RollbackRelease(r.Context(), a, governance.ViaHTTP, chi.URLParam(r, "id"), environment.Normalize(text.FirstNonEmpty(b.Environment, environment.Dev)), b.TargetVersion)
		if err == nil && h.execSvc != nil {
			h.execSvc.Catalog().Invalidate()
		}
		return rel, err
	}))

	api.Get("/candidates", h.requireAnyPermActor("api:read permission required", func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
		items, err := h.store.ListCandidates(r.Context(), r.URL.Query().Get("apiId"))
		if err == nil && !h.canInspectDefinitions(r.Context(), actor) {
			items = redactCandidateDefinitions(items)
		}
		writeList(w, r, items, err)
	}, rbac.PermAPIRead))
	api.Post("/candidates", jsonEPAs(h, mk, nil, "", 0, func(r *http.Request, actor *store.AccountRecord, req struct {
		APIID           string                      `json:"apiId"`
		Environment     string                      `json:"environment"`
		Definition      contract.APIDefinition      `json:"definition"`
		AcceptanceCases []governance.AcceptanceCase `json:"acceptanceCases"`
	}) (any, error) {
		cand, risk, err := h.gov.ProposeCandidate(r.Context(), actor, governance.ViaHTTP, text.FirstNonEmpty(req.APIID, req.Definition.API.ID), environment.Normalize(text.FirstNonEmpty(req.Environment, environment.Dev)), req.Definition, req.AcceptanceCases)
		return map[string]any{"candidate": cand, "risk": risk}, err
	}))
	api.Get("/candidates/{id}/impact", h.requireAnyPerm("api:approve permission required to inspect downstream impact", h.handleCandidateImpact, rbac.PermAPIApprove))
	api.Post("/candidates/{id}/application-smoke", jsonEP(h, nil, "", 0, func(r *http.Request, a *store.AccountRecord, in governance.SmokeRequest) (any, error) {
		if err := h.flushInvocations(r); err != nil {
			return nil, err
		}
		return h.gov.RecordApplicationSmoke(r.Context(), a, chi.URLParam(r, "id"), in)
	}))
	api.Post("/candidates/{id}/acceptance", jsonEP(h, nil, "", -1, func(r *http.Request, a *store.AccountRecord, _ struct{}) (any, error) {
		c, rep, err := h.gov.RunCandidateAcceptance(r.Context(), a, chi.URLParam(r, "id"))
		return map[string]any{"candidate": c, "acceptance": rep}, err
	}))
	api.Post("/candidates/{id}/approve", h.requireActor(func(w http.ResponseWriter, r *http.Request, a *store.AccountRecord) {
		h.decideCandidate(w, r, a, store.DecisionApproved)
	}))
	api.Post("/candidates/{id}/reject", h.requireActor(func(w http.ResponseWriter, r *http.Request, a *store.AccountRecord) {
		h.decideCandidate(w, r, a, store.DecisionChangesRequested)
	}))
	api.Post("/candidates/{id}/activate", jsonEP(h, nil, "", -1, func(r *http.Request, a *store.AccountRecord, _ struct{}) (any, error) {
		rel, err := h.gov.ActivateCandidate(r.Context(), a, governance.ViaHTTP, chi.URLParam(r, "id"))
		if err == nil && h.execSvc != nil {
			h.execSvc.Catalog().Invalidate()
		}
		return rel, err
	}))

	api.Get("/my-apps", h.requireActor(func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
		items, err := h.gov.MyApplications(r.Context(), actor, r.URL.Query().Get("env"))
		writeList(w, r, items, err)
	}))
	api.Post("/my-apps/{id}/renewals", jsonEP(h, nil, "", 0, func(r *http.Request, actor *store.AccountRecord, b struct {
		APIID       string    `json:"apiId"`
		Environment string    `json:"environment"`
		ExpiresAt   time.Time `json:"expiresAt"`
	}) (any, error) {
		return h.gov.RequestRenewal(r.Context(), actor, chi.URLParam(r, "id"), b.APIID, b.Environment, b.ExpiresAt)
	}))
	api.Get("/consumers", h.requireAnyPerm("Insufficient permissions to view consumers", h.handleListConsumers, rbac.PermConsumerManage, rbac.PermAPIApprove, rbac.PermAccessRequest, rbac.PermAPIEdit))
	api.Post("/consumers", jsonPermEPAs(h, mk, rbac.PermConsumerManage, "consumer:manage permission required to manage consumers", 0, h.upsertConsumer))
	api.Post("/consumers/{id}/status", jsonPermEP(h, rbac.PermConsumerManage, "consumer:manage permission required to update consumer status", 0, h.updateConsumerStatus))
	api.Post("/consumers/{id}/credentials", jsonPermEP(h, rbac.PermConsumerManage, "consumer:manage permission required to issue consumer credentials", 0, h.issueCredential))
	api.Delete("/credentials/{id}", jsonPermEP(h, rbac.PermConsumerManage, "consumer:manage permission required to revoke consumer credentials", -1, h.revokeCredential))
	api.Get("/bindings", h.requireAnyPerm("Insufficient permissions to view access bindings", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		items, err := h.store.ListBindings(r.Context(), store.BindingFilter{ConsumerID: q.Get("consumerId"), APIID: q.Get("apiId"), Environment: q.Get("environment")})
		writeList(w, r, items, err)
	}, rbac.PermConsumerManage, rbac.PermAPIApprove, rbac.PermAccessRequest, rbac.PermAPIEdit))
	api.Post("/bindings", jsonPermEPAs(h, mk, rbac.PermConsumerManage, "consumer:manage permission required to manage bindings", 0, h.upsertBinding))
	api.Delete("/bindings/{id}", jsonPermEP(h, rbac.PermConsumerManage, "consumer:manage permission required to revoke bindings", -1, h.revokeBinding))
	api.Get("/catalog/mock", h.requireAnyPerm("api:read permission required", h.handleCatalogMock, rbac.PermAPIRead))
	api.Get("/catalog/releases", h.requireAnyPerm("api:read permission required", h.handleCatalogReleases, rbac.PermAPIRead))
	api.Get("/catalog/openapi", h.requireAnyPerm("api:read permission required", h.handleCatalogOpenAPI, rbac.PermAPIRead))
	api.Get("/catalog/export", h.requireAnyPerm("api:read permission required", h.handleCatalogExport, rbac.PermAPIRead))
	api.Get("/catalog/field-scope", h.requireAnyPerm("api:read permission required", h.handleCatalogFieldScope, rbac.PermAPIRead))
	api.Get("/access-requests", h.requireAnyPerm("Insufficient permissions to view access requests", func(w http.ResponseWriter, r *http.Request) {
		items, err := h.store.ListAccessRequests(r.Context(), r.URL.Query().Get("state"))
		writeList(w, r, items, err)
	}, rbac.PermConsumerManage, rbac.PermAPIApprove, rbac.PermAccessRequest, rbac.PermAPIEdit))
	api.Post("/access-requests", jsonEPAs(h, mk, governance.CanRequestAccess, "Active account required to request access", 0, func(r *http.Request, a *store.AccountRecord, b struct {
		ConsumerID      string   `json:"consumerId"`
		APIID           string   `json:"apiId"`
		Environment     string   `json:"environment"`
		RequestedFields []string `json:"requestedFields"`
		RateLimitPerMin int      `json:"rateLimitPerMin"`
		Reason          string   `json:"reason"`
	}) (any, error) {
		return h.gov.SubmitAccessRequest(r.Context(), a, b.ConsumerID, b.APIID, environment.Default(b.Environment), b.RequestedFields, b.RateLimitPerMin, b.Reason)
	}))
	api.Post("/access-requests/{id}/approve", h.requireActor(func(w http.ResponseWriter, r *http.Request, a *store.AccountRecord) {
		h.decideAccessRequest(w, r, a, "approve")
	}))
	api.Post("/access-requests/{id}/reject", h.requireActor(func(w http.ResponseWriter, r *http.Request, a *store.AccountRecord) {
		h.decideAccessRequest(w, r, a, "reject")
	}))
	api.Get("/write-tickets", h.requireAnyPerm("Insufficient permissions to view write approval tickets", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		items, err := h.store.ListWriteTickets(r.Context(), store.WriteTicketFilter{APIID: q.Get("apiId"), Environment: q.Get("environment"), State: q.Get("state")})
		writeList(w, r, items, err)
	}, rbac.PermAPIPropose, rbac.PermAPIApprove, rbac.PermAPIEdit))
	api.Post("/write-tickets", jsonPermEPAs(h, mk, rbac.PermAPIPropose, "api:propose permission required to request write approval", 0, h.requestWriteTicket))
	api.Post("/write-tickets/{id}/approve", jsonPermEP(h, rbac.PermAPIApprove, "api:approve permission required to approve write tickets", 0, h.approveWriteTicket))
	api.Post("/write-tickets/{id}/revoke", jsonPermEP(h, rbac.PermAPIApprove, "api:approve permission required to revoke write tickets", -1, h.revokeWriteTicket))
	api.Get("/accounts", h.requireAnyPerm("iam:manage permission required to view accounts", h.handleListAccounts, rbac.PermIAMManage))
	api.Post("/accounts", jsonPermEPAs(h, mk, rbac.PermIAMManage, "iam:manage permission required to manage accounts", 0, h.upsertAccount))
	api.Post("/accounts/{id}/status", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to update account status", 0, h.updateAccountStatus))
	revokeSessions := jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to revoke account sessions", -1, h.revokeAccountSessions)
	if v2 {
		api.Post("/accounts/{id}/revoke-sessions", revokeSessions)
	} else {
		api.Post("/iam/accounts/{id}/revoke-sessions", revokeSessions)
	}
	api.Get("/accounts/{id}/tokens", h.requireActor(h.handleListAuthorTokens))
	api.Post("/accounts/{id}/tokens", jsonEPAs(h, tokenMk, nil, "", 0, h.issueAuthorToken))
	if v2 {
		api.Delete("/accounts/{id}/tokens/{tokenId}", jsonEP(h, nil, "", -1, h.revokeAccountToken))
	} else {
		api.Delete("/author-tokens/{id}", jsonEP(h, nil, "", -1, h.revokeAuthorToken))
	}
	api.Get("/roles", h.requireAnyPerm("iam:manage permission required to view roles", h.handleListRoles, rbac.PermIAMManage))
	api.Post("/roles", jsonPermEPAs(h, mk, rbac.PermIAMManage, "iam:manage permission required to manage RBAC roles", 0, h.upsertRole))
	api.Delete("/roles/{id}", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to delete RBAC roles", -1, h.deleteRole))
	api.Get("/policy", h.requireAnyPerm("api:approve or iam:manage permission required to view policy", h.handleGetPolicy, rbac.PermAPIApprove, rbac.PermIAMManage))
	api.Get("/webhooks", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to view webhooks", -1, func(r *http.Request, _ *store.AccountRecord, _ struct{}) (any, error) {
		items, err := h.store.ListWebhooks(r.Context())
		return listPayload(r, items, err)
	}))
	api.Post("/webhooks", jsonPermEPAs(h, mk, rbac.PermIAMManage, "iam:manage permission required to manage webhooks", 0, h.upsertWebhook))
	api.Delete("/webhooks/{id}", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to delete webhooks", -1, h.deleteWebhook))
	api.Post("/webhooks/{id}/test", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to test webhooks", -1, h.testWebhook))
	api.Get("/components", h.requireAnyPerm("api:read permission required", func(w http.ResponseWriter, r *http.Request) {
		items, err := h.store.ListComponents(r.Context(), strings.TrimSpace(r.URL.Query().Get("kind")))
		writeList(w, r, items, err)
	}, rbac.PermAPIRead))
	api.Post("/components", jsonPermEPAs(h, mk, rbac.PermComponentManage, "component:manage permission required to manage API components", 0, h.upsertComponent))
	api.Delete("/components/{id}", jsonPermEP(h, rbac.PermComponentManage, "component:manage permission required to delete API components", -1, h.deleteComponent))
	api.Get("/invocations", h.requireAnyPerm("Insufficient permissions to view invocations", h.handleListInvocations, rbac.PermAPIApprove, rbac.PermIAMManage, rbac.PermAPIEdit))
	api.Get("/audit", h.requireAnyPerm("Insufficient permissions to view audit log", h.handleListAudit, rbac.PermAPIApprove, rbac.PermIAMManage, rbac.PermAPIEdit))
	api.Get("/events", h.requireActor(h.handleSSEEvents))
	api.Get("/snapshot/export", h.requireAnyPerm("iam:manage permission required to export snapshots", func(w http.ResponseWriter, r *http.Request) {
		snap, err := bundle.Export(r.Context(), h.store)
		writeRes(w, r, snap, err)
	}, rbac.PermIAMManage))
	api.Post("/snapshot/import", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to import snapshots", 16*1024*1024, func(r *http.Request, a *store.AccountRecord, snap bundle.SnapshotBundle) (any, error) {
		sum, err := bundle.Import(r.Context(), h.store, a.ID, &snap)
		if err == nil && h.execSvc != nil {
			h.execSvc.Catalog().Invalidate()
		}
		return sum, err
	}))
}
