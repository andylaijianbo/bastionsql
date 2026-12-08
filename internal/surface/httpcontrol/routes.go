package httpcontrol

import (
	"context"
	"crypto/subtle"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	"github.com/bastionsql/bastionsql/internal/engine/guardrails"
	"github.com/bastionsql/bastionsql/internal/engine/ratelimit"
	"github.com/bastionsql/bastionsql/internal/governance"
	"github.com/bastionsql/bastionsql/internal/kernel/authn"
	"github.com/bastionsql/bastionsql/internal/kernel/bundle"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/kernel/ids"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
	"github.com/bastionsql/bastionsql/internal/surface/httpx"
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

type Handler struct {
	store        store.Store
	gov          *governance.Service
	execSvc      *engine.ExecutionService
	dsRegistry   *datasource.Registry
	sysInfo      SystemInfoProvider
	webhookDisp  *governance.WebhookDispatcher
	loginLimiter *ratelimit.Limiter
	trustProxy   bool
	closeOnce    sync.Once
	closeCh      chan struct{}
}

func (h *Handler) SetWebhookDispatcher(d *governance.WebhookDispatcher) { h.webhookDisp = d }
func (h *Handler) SetTrustProxy(trust bool)                             { h.trustProxy = trust }
func (h *Handler) Close() {
	if h == nil || h.closeCh == nil {
		return
	}
	h.closeOnce.Do(func() { close(h.closeCh) })
}

func NewHandler(st store.Store, gov *governance.Service, execSvc *engine.ExecutionService, dsRegistry *datasource.Registry, sysInfo SystemInfoProvider, optLimiter ...*ratelimit.Limiter) *Handler {
	lim := ratelimit.NewLimiter(nil)
	if len(optLimiter) > 0 && optLimiter[0] != nil {
		lim = optLimiter[0]
	}
	return &Handler{store: st, gov: gov, execSvc: execSvc, dsRegistry: dsRegistry, sysInfo: sysInfo, loginLimiter: lim, closeCh: make(chan struct{})}
}

type actorCtxKey struct{}

func jsonEP[Req any](h *Handler, perm func(*store.AccountRecord) bool, denyMsg string, maxBytes int64, fn func(*http.Request, *store.AccountRecord, Req) (any, error)) http.HandlerFunc {
	return h.requireActor(func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
		if perm != nil && !perm(actor) {
			httpx.WriteError(w, r, berr.New(berr.CodeForbidden, denyMsg))
			return
		}
		var req Req
		if maxBytes >= 0 {
			if err := httpx.DecodeJSON(w, r, maxBytes, &req); err != nil {
				httpx.WriteError(w, r, err)
				return
			}
		}
		res, err := fn(r, actor, req)
		writeRes(w, r, res, err)
	})
}

func jsonPermEP[Req any](h *Handler, permKey, denyMsg string, maxBytes int64, fn func(*http.Request, *store.AccountRecord, Req) (any, error)) http.HandlerFunc {
	return h.requireActor(func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
		allowed := governance.CanManageIAM(actor)
		if h.gov != nil {
			allowed = h.gov.HasPermission(r.Context(), actor, permKey)
		}
		if !allowed {
			httpx.WriteError(w, r, berr.New(berr.CodeForbidden, denyMsg))
			return
		}
		var req Req
		if maxBytes >= 0 {
			if err := httpx.DecodeJSON(w, r, maxBytes, &req); err != nil {
				httpx.WriteError(w, r, err)
				return
			}
		}
		res, err := fn(r, actor, req)
		writeRes(w, r, res, err)
	})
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
	return h.requireActor(func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
		if !h.hasAnyPerm(r.Context(), actor, perms...) {
			httpx.WriteError(w, r, berr.New(berr.CodeForbidden, denyMsg))
			return
		}
		fn(w, r)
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
	r.Post("/auth/login", h.handleLogin)
	r.Post("/auth/logout", h.handleLogout)
	r.Get("/auth/session", h.handleSession)
	r.Post("/auth/device/start", h.handleDeviceStart)
	r.Post("/auth/device/token", h.handleDeviceToken)
	r.Post("/auth/device/approve", jsonEP(h, nil, "", 0, func(r *http.Request, acc *store.AccountRecord, body struct {
		UserCode string `json:"userCode"`
		Approve  *bool  `json:"approve"`
	}) (any, error) {
		return h.approveDevice(r.Context(), acc, body.UserCode, body.Approve == nil || *body.Approve)
	}))

	r.Route("/api/v1", func(api chi.Router) {
		api.Use(h.controlAuthMiddleware)
		api.Get("/system/info", h.requireAnyPerm("api:read permission required", h.handleSystemInfo, rbac.PermAPIRead))
		api.Get("/whoami", h.requireActor(func(w http.ResponseWriter, r *http.Request, a *store.AccountRecord) {
			httpx.WriteJSON(w, http.StatusOK, map[string]any{"account": h.accountPayload(r.Context(), a)})
		}))
		api.Get("/datasources", h.requireAnyPerm("datasource:manage or api:edit permission required to list datasources", h.handleListDatasources, rbac.PermDatasourceManage, rbac.PermAPIEdit, rbac.PermAPIApprove))
		api.Post("/datasources", jsonPermEP(h, rbac.PermDatasourceManage, "datasource:manage permission required", 0, h.upsertDatasource))
		api.Post("/datasources/{id}/test", h.requireAnyPerm("datasource:manage or api:edit permission required to test datasources", func(w http.ResponseWriter, r *http.Request) {
			httpx.WriteJSON(w, http.StatusOK, h.dsRegistry.TestConnection(r.Context(), chi.URLParam(r, "id")))
		}, rbac.PermDatasourceManage, rbac.PermAPIEdit, rbac.PermAPIApprove))
		api.Get("/datasources/{id}/schema", h.requireAnyPerm("datasource:manage or api:edit permission required to introspect schema", func(w http.ResponseWriter, r *http.Request) {
			res, err := h.dsRegistry.IntrospectSchema(r.Context(), chi.URLParam(r, "id"))
			writeRes(w, r, res, err)
		}, rbac.PermDatasourceManage, rbac.PermAPIEdit, rbac.PermAPIApprove))

		api.Get("/apis", h.requireAnyPerm("api:read permission required", h.handleListAPIs, rbac.PermAPIRead))
		api.Post("/apis", jsonEP(h, nil, "", 0, func(r *http.Request, actor *store.AccountRecord, req struct {
			ID              string                      `json:"id"`
			Definition      contract.APIDefinition      `json:"definition"`
			AcceptanceCases []governance.AcceptanceCase `json:"acceptanceCases"`
		}) (any, error) {
			saved, ir, err := h.gov.SaveAPIDraft(r.Context(), actor, governance.ViaHTTP, text.FirstNonEmpty(req.ID, req.Definition.API.ID), req.Definition, req.AcceptanceCases)
			return map[string]any{"api": saved, "capability": ir}, err
		}))
		api.Get("/apis/{id}", h.requireActor(func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
			if !h.hasAnyPerm(r.Context(), actor, rbac.PermAPIRead) {
				httpx.WriteError(w, r, berr.New(berr.CodeForbidden, "api:read permission required"))
				return
			}
			h.handleGetAPI(w, r, actor)
		}))
		api.Post("/apis/{id}/lock", jsonEP(h, nil, "", -1, func(r *http.Request, a *store.AccountRecord, _ struct{}) (any, error) {
			return h.gov.AcquireEditLock(r.Context(), a, chi.URLParam(r, "id"))
		}))
		api.Delete("/apis/{id}/lock", jsonEP(h, nil, "", -1, func(r *http.Request, a *store.AccountRecord, _ struct{}) (any, error) {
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
				ActorID: actor.ID, APIID: chi.URLParam(r, "id"), Environment: text.FirstNonEmpty(req.Environment, req.Env, "dev"),
				Params: req.Params, RequestedFields: req.Fields, MaxRows: req.MaxRows, TimeoutMs: req.TimeoutMs, DefinitionOverride: req.Definition,
			})
		}))
		api.Get("/apis/{id}/releases", h.requireActor(func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
			if !h.hasAnyPerm(r.Context(), actor, rbac.PermAPIRead) {
				httpx.WriteError(w, r, berr.New(berr.CodeForbidden, "api:read permission required"))
				return
			}
			items, err := h.store.ListReleases(r.Context(), chi.URLParam(r, "id"), r.URL.Query().Get("env"))
			if err == nil && !h.canInspectDefinitions(r.Context(), actor) {
				items = redactReleaseDefinitions(items)
			}
			writeRes(w, r, map[string]any{"items": items}, err)
		}))
		api.Post("/apis/{id}/cache/purge", jsonPermEP(h, rbac.PermAPIEdit, "api:edit permission required to purge API cache", -1, func(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
			apiID := chi.URLParam(r, "id")
			purged := 0
			if h.execSvc != nil {
				purged = h.execSvc.PurgeCache(apiID)
			}
			_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "api.cache_purged", ResourceType: "api", ResourceID: apiID, Summary: fmt.Sprintf("Purged %d cached responses for %s", purged, apiID)})
			return map[string]any{"purged": purged, "apiId": apiID}, nil
		}))
		api.Post("/apis/{id}/rollback", jsonEP(h, nil, "", 0, func(r *http.Request, a *store.AccountRecord, b struct {
			TargetVersion int    `json:"targetVersion"`
			Environment   string `json:"environment"`
		}) (any, error) {
			rel, err := h.gov.RollbackRelease(r.Context(), a, governance.ViaHTTP, chi.URLParam(r, "id"), text.FirstNonEmpty(b.Environment, "dev"), b.TargetVersion)
			if err == nil && h.execSvc != nil {
				h.execSvc.InvalidateCatalog()
			}
			return rel, err
		}))

		api.Get("/candidates", h.requireActor(func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
			if !h.hasAnyPerm(r.Context(), actor, rbac.PermAPIRead) {
				httpx.WriteError(w, r, berr.New(berr.CodeForbidden, "api:read permission required"))
				return
			}
			items, err := h.store.ListCandidates(r.Context(), r.URL.Query().Get("apiId"))
			if err == nil && !h.canInspectDefinitions(r.Context(), actor) {
				items = redactCandidateDefinitions(items)
			}
			writeRes(w, r, map[string]any{"items": items}, err)
		}))
		api.Post("/candidates", jsonEP(h, nil, "", 0, func(r *http.Request, actor *store.AccountRecord, req struct {
			APIID           string                      `json:"apiId"`
			Environment     string                      `json:"environment"`
			Definition      contract.APIDefinition      `json:"definition"`
			AcceptanceCases []governance.AcceptanceCase `json:"acceptanceCases"`
		}) (any, error) {
			cand, risk, err := h.gov.ProposeCandidate(r.Context(), actor, governance.ViaHTTP, text.FirstNonEmpty(req.APIID, req.Definition.API.ID), text.FirstNonEmpty(req.Environment, "dev"), req.Definition, req.AcceptanceCases)
			return map[string]any{"candidate": cand, "risk": risk}, err
		}))
		api.Post("/candidates/{id}/acceptance", jsonEP(h, nil, "", -1, func(r *http.Request, a *store.AccountRecord, _ struct{}) (any, error) {
			c, rep, err := h.gov.RunCandidateAcceptance(r.Context(), a, chi.URLParam(r, "id"))
			return map[string]any{"candidate": c, "acceptance": rep}, err
		}))
		api.Post("/candidates/{id}/approve", h.requireActor(func(w http.ResponseWriter, r *http.Request, a *store.AccountRecord) {
			h.decideCandidate(w, r, a, "Approved")
		}))
		api.Post("/candidates/{id}/reject", h.requireActor(func(w http.ResponseWriter, r *http.Request, a *store.AccountRecord) {
			h.decideCandidate(w, r, a, "ChangesRequested")
		}))
		api.Post("/candidates/{id}/activate", jsonEP(h, nil, "", -1, func(r *http.Request, a *store.AccountRecord, _ struct{}) (any, error) {
			rel, err := h.gov.ActivateCandidate(r.Context(), a, governance.ViaHTTP, chi.URLParam(r, "id"))
			if err == nil && h.execSvc != nil {
				h.execSvc.InvalidateCatalog()
			}
			return rel, err
		}))

		api.Get("/consumers", h.requireAnyPerm("Insufficient permissions to view consumers", h.handleListConsumers, rbac.PermConsumerManage, rbac.PermAPIApprove, rbac.PermAccessRequest, rbac.PermAPIEdit))
		api.Post("/consumers", jsonPermEP(h, rbac.PermConsumerManage, "consumer:manage permission required to manage consumers", 0, h.upsertConsumer))
		api.Post("/consumers/{id}/status", jsonPermEP(h, rbac.PermConsumerManage, "consumer:manage permission required to update consumer status", 0, h.updateConsumerStatus))
		api.Post("/consumers/{id}/credentials", jsonPermEP(h, rbac.PermConsumerManage, "consumer:manage permission required to issue consumer credentials", 0, h.issueCredential))
		api.Delete("/credentials/{id}", jsonPermEP(h, rbac.PermConsumerManage, "consumer:manage permission required to revoke consumer credentials", -1, h.revokeCredential))
		api.Get("/bindings", h.requireAnyPerm("Insufficient permissions to view access bindings", func(w http.ResponseWriter, r *http.Request) {
			q := r.URL.Query()
			items, err := h.store.ListBindings(r.Context(), store.BindingFilter{ConsumerID: q.Get("consumerId"), APIID: q.Get("apiId"), Environment: q.Get("environment")})
			writeRes(w, r, map[string]any{"items": items}, err)
		}, rbac.PermConsumerManage, rbac.PermAPIApprove, rbac.PermAccessRequest, rbac.PermAPIEdit))
		api.Post("/bindings", jsonPermEP(h, rbac.PermConsumerManage, "consumer:manage permission required to manage bindings", 0, h.upsertBinding))
		api.Delete("/bindings/{id}", jsonPermEP(h, rbac.PermConsumerManage, "consumer:manage permission required to revoke bindings", -1, h.revokeBinding))
		api.Get("/catalog/openapi", h.requireAnyPerm("api:read permission required", h.handleCatalogOpenAPI, rbac.PermAPIRead))
		api.Get("/access-requests", h.requireAnyPerm("Insufficient permissions to view access requests", func(w http.ResponseWriter, r *http.Request) {
			items, err := h.store.ListAccessRequests(r.Context(), r.URL.Query().Get("state"))
			writeRes(w, r, map[string]any{"items": items}, err)
		}, rbac.PermConsumerManage, rbac.PermAPIApprove, rbac.PermAccessRequest, rbac.PermAPIEdit))
		api.Post("/access-requests", jsonEP(h, governance.CanRequestAccess, "Active account required to request access", 0, func(r *http.Request, a *store.AccountRecord, b struct {
			ConsumerID      string   `json:"consumerId"`
			APIID           string   `json:"apiId"`
			Environment     string   `json:"environment"`
			RequestedFields []string `json:"requestedFields"`
			RateLimitPerMin int      `json:"rateLimitPerMin"`
			Reason          string   `json:"reason"`
		}) (any, error) {
			return h.gov.SubmitAccessRequest(r.Context(), a, b.ConsumerID, b.APIID, b.Environment, b.RequestedFields, b.RateLimitPerMin, b.Reason)
		}))
		api.Post("/access-requests/{id}/approve", h.requireActor(func(w http.ResponseWriter, r *http.Request, a *store.AccountRecord) {
			h.decideAccessRequest(w, r, a, "Approved")
		}))
		api.Post("/access-requests/{id}/reject", h.requireActor(func(w http.ResponseWriter, r *http.Request, a *store.AccountRecord) {
			h.decideAccessRequest(w, r, a, "Rejected")
		}))
		api.Get("/write-tickets", h.requireAnyPerm("Insufficient permissions to view write approval tickets", func(w http.ResponseWriter, r *http.Request) {
			q := r.URL.Query()
			items, err := h.store.ListWriteTickets(r.Context(), store.WriteTicketFilter{APIID: q.Get("apiId"), Environment: q.Get("environment"), State: q.Get("state")})
			writeRes(w, r, map[string]any{"items": items}, err)
		}, rbac.PermAPIPropose, rbac.PermAPIApprove, rbac.PermAPIEdit))
		api.Post("/write-tickets", jsonPermEP(h, rbac.PermAPIPropose, "api:propose permission required to request write approval", 0, h.requestWriteTicket))
		api.Post("/write-tickets/{id}/approve", jsonPermEP(h, rbac.PermAPIApprove, "api:approve permission required to approve write tickets", 0, h.approveWriteTicket))
		api.Post("/write-tickets/{id}/revoke", jsonPermEP(h, rbac.PermAPIApprove, "api:approve permission required to revoke write tickets", -1, h.revokeWriteTicket))
		api.Get("/accounts", h.requireAnyPerm("iam:manage permission required to view accounts", h.handleListAccounts, rbac.PermIAMManage))
		api.Post("/accounts", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to manage accounts", 0, h.upsertAccount))
		api.Post("/accounts/{id}/status", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to update account status", 0, h.updateAccountStatus))
		api.Get("/accounts/{id}/tokens", h.requireActor(h.handleListAuthorTokens))
		api.Post("/accounts/{id}/tokens", jsonEP(h, nil, "", 0, h.issueAuthorToken))
		api.Delete("/author-tokens/{id}", jsonEP(h, nil, "", -1, h.revokeAuthorToken))
		api.Get("/roles", h.requireAnyPerm("iam:manage permission required to view roles", h.handleListRoles, rbac.PermIAMManage))
		api.Post("/roles", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to manage RBAC roles", 0, h.upsertRole))
		api.Delete("/roles/{id}", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to delete RBAC roles", -1, h.deleteRole))
		api.Get("/policy", h.requireAnyPerm("api:approve or iam:manage permission required to view policy", h.handleGetPolicy, rbac.PermAPIApprove, rbac.PermIAMManage))
		api.Get("/webhooks", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to view webhooks", -1, func(r *http.Request, _ *store.AccountRecord, _ struct{}) (any, error) {
			items, err := h.store.ListWebhooks(r.Context())
			return map[string]any{"items": items}, err
		}))
		api.Post("/webhooks", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to manage webhooks", 0, h.upsertWebhook))
		api.Delete("/webhooks/{id}", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to delete webhooks", -1, h.deleteWebhook))
		api.Post("/webhooks/{id}/test", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to test webhooks", -1, h.testWebhook))
		api.Get("/components", h.requireAnyPerm("api:read permission required", func(w http.ResponseWriter, r *http.Request) {
			items, err := h.store.ListComponents(r.Context(), strings.TrimSpace(r.URL.Query().Get("kind")))
			writeRes(w, r, map[string]any{"items": items}, err)
		}, rbac.PermAPIRead))
		api.Post("/components", jsonPermEP(h, rbac.PermComponentManage, "component:manage permission required to manage API components", 0, h.upsertComponent))
		api.Delete("/components/{id}", jsonPermEP(h, rbac.PermComponentManage, "component:manage permission required to delete API components", -1, h.deleteComponent))
		api.Get("/invocations", h.requireAnyPerm("Insufficient permissions to view invocations", h.handleListInvocations, rbac.PermAPIApprove, rbac.PermIAMManage, rbac.PermAPIEdit))
		api.Get("/audit", h.requireAnyPerm("Insufficient permissions to view audit log", h.handleListAudit, rbac.PermAPIApprove, rbac.PermIAMManage, rbac.PermAPIEdit))
		api.Get("/events", h.handleSSEEvents)
		api.Get("/snapshot/export", h.requireAnyPerm("iam:manage permission required to export snapshots", func(w http.ResponseWriter, r *http.Request) {
			snap, err := bundle.Export(r.Context(), h.store)
			writeRes(w, r, snap, err)
		}, rbac.PermIAMManage))
		api.Post("/snapshot/import", jsonPermEP(h, rbac.PermIAMManage, "iam:manage permission required to import snapshots", 16*1024*1024, func(r *http.Request, a *store.AccountRecord, snap bundle.SnapshotBundle) (any, error) {
			sum, err := bundle.Import(r.Context(), h.store, a.ID, &snap)
			if err == nil && h.execSvc != nil {
				h.execSvc.InvalidateCatalog()
			}
			return sum, err
		}))
	})
}

func (h *Handler) resolveAuth(r *http.Request) (*store.AccountRecord, *store.SessionRecord, *berr.BastionError) {
	if tok := httpx.ExtractBearerToken(r); tok != "" {
		if strings.HasPrefix(tok, "bsql_c_") {
			return nil, nil, berr.New(berr.CodeForbidden, "Consumer credentials (bsql_c_*) cannot access the Control Plane")
		}
		acc, err := h.store.AuthenticateAuthorByTokenHash(r.Context(), hash.SHA256Hex([]byte(tok)))
		if err != nil {
			return nil, nil, berr.New(berr.CodeExecutionFailed, err.Error())
		}
		if acc == nil || !strings.EqualFold(acc.Status, "active") {
			return nil, nil, berr.New(berr.CodeUnauthenticated, "Invalid, disabled, or expired author token")
		}
		return acc, nil, nil
	}
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		return nil, nil, berr.New(berr.CodeUnauthenticated, "Control plane session or author bearer token required")
	}
	sess, err := h.store.GetSession(r.Context(), cookie.Value)
	if err != nil {
		return nil, nil, berr.New(berr.CodeExecutionFailed, err.Error())
	}
	if sess == nil {
		return nil, nil, berr.New(berr.CodeUnauthenticated, "Session expired or invalid")
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
		csrf := strings.TrimSpace(r.Header.Get("X-Bastion-CSRF"))
		if csrf == "" || subtle.ConstantTimeCompare([]byte(csrf), []byte(sess.CSRFToken)) != 1 {
			return nil, nil, berr.New(berr.CodeForbidden, "Missing or invalid X-Bastion-CSRF header")
		}
	}
	acc, err := h.store.GetAccount(r.Context(), sess.AccountID)
	if err != nil {
		return nil, nil, berr.New(berr.CodeExecutionFailed, err.Error())
	}
	if acc == nil || !strings.EqualFold(acc.Status, "active") {
		return nil, nil, berr.New(berr.CodeUnauthenticated, "Account unavailable")
	}
	return acc, sess, nil
}

func (h *Handler) controlAuthMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		acc, _, bErr := h.resolveAuth(r)
		if bErr != nil {
			httpx.WriteError(w, r, bErr)
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), actorCtxKey{}, acc)))
	})
}
func (h *Handler) requireActor(fn func(http.ResponseWriter, *http.Request, *store.AccountRecord)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if acc, ok := r.Context().Value(actorCtxKey{}).(*store.AccountRecord); ok && acc != nil {
			fn(w, r, acc)
			return
		}
		if acc, _, bErr := h.resolveAuth(r); bErr != nil {
			httpx.WriteError(w, r, bErr)
		} else {
			fn(w, r, acc)
		}
	}
}

func (h *Handler) handleLogin(w http.ResponseWriter, r *http.Request) {
	var body struct{ Username, Password string }
	if err := httpx.DecodeJSON(w, r, httpx.DefaultMaxJSONBytes, &body); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	username := strings.TrimSpace(body.Username)
	if username == "" || body.Password == "" {
		httpx.WriteError(w, r, berr.New(berr.CodeValidationFailed, "username and password are required"))
		return
	}
	clientIP := guardrails.ExtractClientIP(r, h.trustProxy)
	if clientIP == "" {
		clientIP = r.RemoteAddr
	}
	if err := h.loginLimiter.Allow(r.Context(), "loginip:"+clientIP, 60); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if err := h.loginLimiter.Allow(r.Context(), "login:"+clientIP+":"+strings.ToLower(username), 20); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	matched, _ := h.store.GetAccount(r.Context(), username)
	if matched == nil {
		if list, err := h.store.ListAccounts(r.Context()); err == nil {
			for i := range list {
				if strings.EqualFold(list[i].Name, username) || strings.EqualFold(list[i].ID, username) {
					matched, _ = h.store.GetAccount(r.Context(), list[i].ID)
					break
				}
			}
		}
	}
	if matched == nil {
		_ = authn.VerifyPassword(authn.DummyHash, body.Password)
		httpx.WriteError(w, r, berr.New(berr.CodeUnauthenticated, "Invalid username or password"))
		return
	}
	if !authn.VerifyPassword(matched.PasswordHash, body.Password) || !strings.EqualFold(matched.Kind, "human") || !strings.EqualFold(matched.Status, "active") {
		httpx.WriteError(w, r, berr.New(berr.CodeUnauthenticated, "Invalid username or password"))
		return
	}
	if prev, err := r.Cookie(sessionCookieName); err == nil && strings.TrimSpace(prev.Value) != "" {
		_ = h.store.DeleteSession(r.Context(), prev.Value)
	}
	sessID, csrf := ids.New("sess_", 16), ids.Hex(16)
	if err := h.store.CreateSession(r.Context(), store.SessionRecord{ID: sessID, AccountID: matched.ID, CSRFToken: csrf, ExpiresAt: time.Now().UTC().Add(12 * time.Hour)}); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	httpx.SetSessionCookie(w, r, sessionCookieName, sessID, 12*3600, h.trustProxy)
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: matched.ID, Action: "auth.login", ResourceType: "session", ResourceID: sessID, Summary: "User signed in to Control Plane"})
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"authenticated": true, "csrfToken": csrf, "account": h.accountPayload(r.Context(), matched)})
}

func (h *Handler) handleLogout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(sessionCookieName); err == nil && c.Value != "" {
		if sess, sErr := h.store.GetSession(r.Context(), c.Value); sErr == nil && sess != nil {
			csrf := strings.TrimSpace(r.Header.Get("X-Bastion-CSRF"))
			if csrf == "" || subtle.ConstantTimeCompare([]byte(csrf), []byte(sess.CSRFToken)) != 1 {
				httpx.WriteError(w, r, berr.New(berr.CodeForbidden, "Missing or invalid X-Bastion-CSRF header"))
				return
			}
		}
		_ = h.store.DeleteSession(r.Context(), c.Value)
	}
	httpx.SetSessionCookie(w, r, sessionCookieName, "", -1, h.trustProxy)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (h *Handler) handleSession(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(sessionCookieName); err == nil && strings.TrimSpace(c.Value) != "" {
		if sess, sErr := h.store.GetSession(r.Context(), c.Value); sErr == nil && sess != nil {
			if acc, aErr := h.store.GetAccount(r.Context(), sess.AccountID); aErr == nil && acc != nil && strings.EqualFold(acc.Status, "active") {
				httpx.WriteJSON(w, http.StatusOK, map[string]any{"authenticated": true, "csrfToken": sess.CSRFToken, "account": h.accountPayload(r.Context(), acc)})
				return
			}
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"authenticated": false})
}

func (h *Handler) handleDeviceStart(w http.ResponseWriter, r *http.Request) {
	clientIP := guardrails.ExtractClientIP(r, h.trustProxy)
	if err := h.loginLimiter.Allow(r.Context(), "devstart:"+clientIP, 15); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	devCode, userCode, now := ids.Hex(16), strings.ToUpper(ids.Hex(3)[:4])+"-"+strings.ToUpper(ids.Hex(3)[:4]), time.Now().UTC()
	if err := h.store.PruneDeviceCodes(r.Context(), now); err != nil {
		httpx.WriteError(w, r, berr.New(berr.CodeExecutionFailed, "Prune expired device codes").WithCause(err))
		return
	}
	pending, err := h.store.CountPendingDeviceCodes(r.Context(), now)
	if err != nil {
		httpx.WriteError(w, r, berr.New(berr.CodeExecutionFailed, "Count pending device codes").WithCause(err))
		return
	}
	if pending >= maxPendingDevices {
		httpx.WriteError(w, r, berr.New(berr.CodeRateLimited, "Too many pending device login flows; retry shortly"))
		return
	}
	if err := h.store.CreateDeviceCode(r.Context(), store.DeviceCodeRecord{
		DeviceCode: devCode, UserCode: userCode, Status: "pending", ExpiresAt: now.Add(10 * time.Minute),
	}); err != nil {
		httpx.WriteError(w, r, berr.New(berr.CodeExecutionFailed, "Create device code").WithCause(err))
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"deviceCode": devCode, "userCode": userCode, "verificationUri": "/auth/device?code=" + url.QueryEscape(userCode), "expiresInSeconds": 600, "intervalSeconds": 2})
}

func (h *Handler) approveDevice(ctx context.Context, acc *store.AccountRecord, userCode string, approve bool) (any, error) {
	if !strings.EqualFold(acc.Kind, "human") || !strings.EqualFold(acc.Status, "active") {
		return nil, berr.New(berr.CodeForbidden, "Only active human accounts can approve device flows")
	}
	if err := h.loginLimiter.Allow(ctx, "devapprove:"+acc.ID, 15); err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	target, err := h.store.FindPendingDeviceCode(ctx, userCode, now)
	if err != nil {
		return nil, err
	}
	if target == nil {
		return nil, berr.New(berr.CodeNotFound, "Device userCode not found or expired")
	}
	if !approve {
		ok, err := h.store.ResolveDeviceCode(ctx, target.UserCode, "denied", "", "", now)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, berr.New(berr.CodeNotFound, "Device userCode not found or expired")
		}
		return map[string]any{"ok": true, "denied": true}, nil
	}
	rawTok, exp := ids.New("bsql_a_", 20), now.Add(30*24*time.Hour)
	tokRec := store.AuthorTokenRecord{ID: ids.New("atok_", 8), AccountID: acc.ID, Name: "device-flow-" + target.UserCode, Prefix: rawTok[:12], TokenHash: hash.SHA256Hex([]byte(rawTok)), ExpiresAt: &exp}
	if err := h.store.CreateAuthorToken(ctx, tokRec); err != nil {
		return nil, err
	}
	ok, err := h.store.ResolveDeviceCode(ctx, target.UserCode, "approved", acc.ID, rawTok, now)
	if err != nil || !ok {
		_ = h.store.RevokeAuthorToken(ctx, tokRec.ID)
		if err != nil {
			return nil, err
		}
		return nil, berr.New(berr.CodeNotFound, "Device userCode not found or expired")
	}
	_, _ = h.store.AppendAudit(ctx, audit.Event{ActorID: acc.ID, Action: "auth.device_approved", ResourceType: "author_token", ResourceID: tokRec.ID, Summary: "Device code flow approved"})
	return map[string]any{"ok": true}, nil
}

func (h *Handler) handleDeviceToken(w http.ResponseWriter, r *http.Request) {
	clientIP := guardrails.ExtractClientIP(r, h.trustProxy)
	if err := h.loginLimiter.Allow(r.Context(), "devpoll:"+clientIP, 60); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	var body struct {
		DeviceCode string `json:"deviceCode"`
	}
	if err := httpx.DecodeJSON(w, r, httpx.DefaultMaxJSONBytes, &body); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	code := strings.TrimSpace(body.DeviceCode)
	e, err := h.store.ConsumeDeviceCode(r.Context(), code, time.Now().UTC())
	if err != nil {
		httpx.WriteError(w, r, berr.New(berr.CodeExecutionFailed, "Consume device code").WithCause(err))
		return
	}
	if e == nil {
		httpx.WriteError(w, r, berr.New(berr.CodeNotFound, "Unknown or expired deviceCode"))
		return
	}
	switch e.Status {
	case "denied":
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"status": "denied"})
	case "approved":
		acc, aErr := h.store.GetAccount(r.Context(), e.AccountID)
		if aErr != nil || acc == nil {
			httpx.WriteError(w, r, berr.New(berr.CodeNotFound, "Device code account no longer exists"))
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"status": "approved", "token": e.Token, "account": accountDTO(acc)})
	default:
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"status": "pending"})
	}
}
