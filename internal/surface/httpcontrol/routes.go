package httpcontrol

import (
	"context"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	"github.com/bastionsql/bastionsql/internal/engine/guardrails"
	"github.com/bastionsql/bastionsql/internal/engine/ratelimit"
	"github.com/bastionsql/bastionsql/internal/governance"
	"github.com/bastionsql/bastionsql/internal/kernel/bundle"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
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

const dummyPBKDF2Hash = "pbkdf2_sha256$100000$000102030405060708090a0b0c0d0e0f$000102030405060708090a0b0c0d0e0f000102030405060708090a0b0c0d0e0f"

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

func HashPassword(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	dk, err := pbkdf2.Key(sha256.New, password, salt, 100000, 32)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("pbkdf2_sha256$100000$%s$%s", hex.EncodeToString(salt), hex.EncodeToString(dk)), nil
}

func VerifyPassword(stored, password string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) != 4 || parts[0] != "pbkdf2_sha256" {
		return false
	}
	iter, err := strconv.Atoi(parts[1])
	salt, err1 := hex.DecodeString(parts[2])
	want, err2 := hex.DecodeString(parts[3])
	if err != nil || iter < 1000 || err1 != nil || err2 != nil {
		return false
	}
	got, err := pbkdf2.Key(sha256.New, password, salt, iter, len(want))
	return err == nil && subtle.ConstantTimeCompare(got, want) == 1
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
		api.Get("/system/info", h.requireAnyPerm("api:read permission required", h.handleSystemInfo, "api:read"))
		api.Get("/whoami", h.requireActor(func(w http.ResponseWriter, r *http.Request, a *store.AccountRecord) {
			httpx.WriteJSON(w, http.StatusOK, map[string]any{"account": h.accountPayload(r.Context(), a)})
		}))
		api.Get("/datasources", h.requireAnyPerm("datasource:manage or api:edit permission required to list datasources", h.handleListDatasources, "datasource:manage", "api:edit", "api:approve"))
		api.Post("/datasources", jsonPermEP(h, "datasource:manage", "datasource:manage permission required", 0, h.upsertDatasource))
		api.Post("/datasources/{id}/test", h.requireAnyPerm("datasource:manage or api:edit permission required to test datasources", func(w http.ResponseWriter, r *http.Request) {
			httpx.WriteJSON(w, http.StatusOK, h.dsRegistry.TestConnection(r.Context(), chi.URLParam(r, "id")))
		}, "datasource:manage", "api:edit", "api:approve"))
		api.Get("/datasources/{id}/schema", h.requireAnyPerm("datasource:manage or api:edit permission required to introspect schema", func(w http.ResponseWriter, r *http.Request) {
			res, err := h.dsRegistry.IntrospectSchema(r.Context(), chi.URLParam(r, "id"))
			writeRes(w, r, res, err)
		}, "datasource:manage", "api:edit", "api:approve"))

		api.Get("/apis", h.requireAnyPerm("api:read permission required", h.handleListAPIs, "api:read"))
		api.Post("/apis", jsonEP(h, nil, "", 0, func(r *http.Request, actor *store.AccountRecord, req struct {
			ID              string                      `json:"id"`
			Definition      contract.APIDefinition      `json:"definition"`
			AcceptanceCases []governance.AcceptanceCase `json:"acceptanceCases"`
		}) (any, error) {
			saved, ir, err := h.gov.SaveAPIDraft(r.Context(), actor, governance.ViaHTTP, httpx.FirstNonEmpty(req.ID, req.Definition.API.ID), req.Definition, req.AcceptanceCases)
			return map[string]any{"api": saved, "capability": ir}, err
		}))
		api.Get("/apis/{id}", h.requireActor(func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
			if !h.hasAnyPerm(r.Context(), actor, "api:read") {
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
		api.Post("/apis/{id}/debug-run", jsonPermEP(h, "api:edit", "api:edit permission required to execute debug runs", 0, func(r *http.Request, actor *store.AccountRecord, req struct {
			Environment, Env string
			Params           map[string]any          `json:"params"`
			Fields           []string                `json:"fields"`
			MaxRows          int                     `json:"maxRows"`
			TimeoutMs        int                     `json:"timeoutMs"`
			Definition       *contract.APIDefinition `json:"definition"`
		}) (any, error) {
			return h.execSvc.ExecuteDebug(r.Context(), engine.DebugRequest{
				ActorID: actor.ID, APIID: chi.URLParam(r, "id"), Environment: httpx.FirstNonEmpty(req.Environment, req.Env, "dev"),
				Params: req.Params, RequestedFields: req.Fields, MaxRows: req.MaxRows, TimeoutMs: req.TimeoutMs, DefinitionOverride: req.Definition,
			})
		}))
		api.Get("/apis/{id}/releases", h.requireActor(func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
			if !h.hasAnyPerm(r.Context(), actor, "api:read") {
				httpx.WriteError(w, r, berr.New(berr.CodeForbidden, "api:read permission required"))
				return
			}
			items, err := h.store.ListReleases(r.Context(), chi.URLParam(r, "id"), r.URL.Query().Get("env"))
			if err == nil && !h.canInspectDefinitions(r.Context(), actor) {
				items = redactReleaseDefinitions(items)
			}
			writeRes(w, r, map[string]any{"items": items}, err)
		}))
		api.Post("/apis/{id}/cache/purge", jsonPermEP(h, "api:edit", "api:edit permission required to purge API cache", -1, func(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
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
			rel, err := h.gov.RollbackRelease(r.Context(), a, governance.ViaHTTP, chi.URLParam(r, "id"), httpx.FirstNonEmpty(b.Environment, "dev"), b.TargetVersion)
			if err == nil && h.execSvc != nil {
				h.execSvc.InvalidateCatalog()
			}
			return rel, err
		}))

		api.Get("/candidates", h.requireActor(func(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
			if !h.hasAnyPerm(r.Context(), actor, "api:read") {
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
			cand, risk, err := h.gov.ProposeCandidate(r.Context(), actor, governance.ViaHTTP, httpx.FirstNonEmpty(req.APIID, req.Definition.API.ID), httpx.FirstNonEmpty(req.Environment, "dev"), req.Definition, req.AcceptanceCases)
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

		api.Get("/consumers", h.requireAnyPerm("Insufficient permissions to view consumers", h.handleListConsumers, "consumer:manage", "api:approve", "access:request", "api:edit"))
		api.Post("/consumers", jsonPermEP(h, "consumer:manage", "consumer:manage permission required to manage consumers", 0, h.upsertConsumer))
		api.Post("/consumers/{id}/status", jsonPermEP(h, "consumer:manage", "consumer:manage permission required to update consumer status", 0, h.updateConsumerStatus))
		api.Post("/consumers/{id}/credentials", jsonPermEP(h, "consumer:manage", "consumer:manage permission required to issue consumer credentials", 0, h.issueCredential))
		api.Delete("/credentials/{id}", jsonPermEP(h, "consumer:manage", "consumer:manage permission required to revoke consumer credentials", -1, h.revokeCredential))
		api.Get("/bindings", h.requireAnyPerm("Insufficient permissions to view access bindings", func(w http.ResponseWriter, r *http.Request) {
			q := r.URL.Query()
			items, err := h.store.ListBindings(r.Context(), store.BindingFilter{ConsumerID: q.Get("consumerId"), APIID: q.Get("apiId"), Environment: q.Get("environment")})
			writeRes(w, r, map[string]any{"items": items}, err)
		}, "consumer:manage", "api:approve", "access:request", "api:edit"))
		api.Post("/bindings", jsonPermEP(h, "consumer:manage", "consumer:manage permission required to manage bindings", 0, h.upsertBinding))
		api.Delete("/bindings/{id}", jsonPermEP(h, "consumer:manage", "consumer:manage permission required to revoke bindings", -1, h.revokeBinding))
		api.Get("/catalog/openapi", h.requireAnyPerm("api:read permission required", h.handleCatalogOpenAPI, "api:read"))
		api.Get("/access-requests", h.requireAnyPerm("Insufficient permissions to view access requests", func(w http.ResponseWriter, r *http.Request) {
			items, err := h.store.ListAccessRequests(r.Context(), r.URL.Query().Get("state"))
			writeRes(w, r, map[string]any{"items": items}, err)
		}, "consumer:manage", "api:approve", "access:request", "api:edit"))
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
		}, "api:propose", "api:approve", "api:edit"))
		api.Post("/write-tickets", jsonPermEP(h, "api:propose", "api:propose permission required to request write approval", 0, h.requestWriteTicket))
		api.Post("/write-tickets/{id}/approve", jsonPermEP(h, "api:approve", "api:approve permission required to approve write tickets", 0, h.approveWriteTicket))
		api.Post("/write-tickets/{id}/revoke", jsonPermEP(h, "api:approve", "api:approve permission required to revoke write tickets", -1, h.revokeWriteTicket))
		api.Get("/accounts", h.requireAnyPerm("iam:manage permission required to view accounts", h.handleListAccounts, "iam:manage"))
		api.Post("/accounts", jsonPermEP(h, "iam:manage", "iam:manage permission required to manage accounts", 0, h.upsertAccount))
		api.Post("/accounts/{id}/status", jsonPermEP(h, "iam:manage", "iam:manage permission required to update account status", 0, h.updateAccountStatus))
		api.Get("/accounts/{id}/tokens", h.requireActor(h.handleListAuthorTokens))
		api.Post("/accounts/{id}/tokens", jsonEP(h, nil, "", 0, h.issueAuthorToken))
		api.Delete("/author-tokens/{id}", jsonEP(h, nil, "", -1, h.revokeAuthorToken))
		api.Get("/roles", h.requireAnyPerm("iam:manage permission required to view roles", h.handleListRoles, "iam:manage"))
		api.Post("/roles", jsonPermEP(h, "iam:manage", "iam:manage permission required to manage RBAC roles", 0, h.upsertRole))
		api.Delete("/roles/{id}", jsonPermEP(h, "iam:manage", "iam:manage permission required to delete RBAC roles", -1, h.deleteRole))
		api.Get("/policy", h.requireAnyPerm("api:approve or iam:manage permission required to view policy", h.handleGetPolicy, "api:approve", "iam:manage"))
		api.Get("/webhooks", jsonPermEP(h, "iam:manage", "iam:manage permission required to view webhooks", -1, func(r *http.Request, _ *store.AccountRecord, _ struct{}) (any, error) {
			items, err := h.store.ListWebhooks(r.Context())
			return map[string]any{"items": items}, err
		}))
		api.Post("/webhooks", jsonPermEP(h, "iam:manage", "iam:manage permission required to manage webhooks", 0, h.upsertWebhook))
		api.Delete("/webhooks/{id}", jsonPermEP(h, "iam:manage", "iam:manage permission required to delete webhooks", -1, h.deleteWebhook))
		api.Post("/webhooks/{id}/test", jsonPermEP(h, "iam:manage", "iam:manage permission required to test webhooks", -1, h.testWebhook))
		api.Get("/components", h.requireAnyPerm("api:read permission required", func(w http.ResponseWriter, r *http.Request) {
			items, err := h.store.ListComponents(r.Context(), strings.TrimSpace(r.URL.Query().Get("kind")))
			writeRes(w, r, map[string]any{"items": items}, err)
		}, "api:read"))
		api.Post("/components", jsonPermEP(h, "component:manage", "component:manage permission required to manage API components", 0, h.upsertComponent))
		api.Delete("/components/{id}", jsonPermEP(h, "component:manage", "component:manage permission required to delete API components", -1, h.deleteComponent))
		api.Get("/invocations", h.requireAnyPerm("Insufficient permissions to view invocations", h.handleListInvocations, "api:approve", "iam:manage", "api:edit"))
		api.Get("/audit", h.requireAnyPerm("Insufficient permissions to view audit log", h.handleListAudit, "api:approve", "iam:manage", "api:edit"))
		api.Get("/events", h.handleSSEEvents)
		api.Get("/snapshot/export", h.requireAnyPerm("iam:manage permission required to export snapshots", func(w http.ResponseWriter, r *http.Request) {
			snap, err := bundle.Export(r.Context(), h.store)
			writeRes(w, r, snap, err)
		}, "iam:manage"))
		api.Post("/snapshot/import", jsonPermEP(h, "iam:manage", "iam:manage permission required to import snapshots", 16*1024*1024, func(r *http.Request, a *store.AccountRecord, snap bundle.SnapshotBundle) (any, error) {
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
		_ = VerifyPassword(dummyPBKDF2Hash, body.Password)
		httpx.WriteError(w, r, berr.New(berr.CodeUnauthenticated, "Invalid username or password"))
		return
	}
	if !VerifyPassword(matched.PasswordHash, body.Password) || !strings.EqualFold(matched.Kind, "human") || !strings.EqualFold(matched.Status, "active") {
		httpx.WriteError(w, r, berr.New(berr.CodeUnauthenticated, "Invalid username or password"))
		return
	}
	if prev, err := r.Cookie(sessionCookieName); err == nil && strings.TrimSpace(prev.Value) != "" {
		_ = h.store.DeleteSession(r.Context(), prev.Value)
	}
	sessID, csrf := "sess_"+httpx.RandomHex(16), httpx.RandomHex(16)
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
	devCode, userCode, now := httpx.RandomHex(16), strings.ToUpper(httpx.RandomHex(3)[:4])+"-"+strings.ToUpper(httpx.RandomHex(3)[:4]), time.Now().UTC()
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
	rawTok, exp := "bsql_a_"+httpx.RandomHex(20), now.Add(30*24*time.Hour)
	tokRec := store.AuthorTokenRecord{ID: "atok_" + httpx.RandomHex(8), AccountID: acc.ID, Name: "device-flow-" + target.UserCode, Prefix: rawTok[:12], TokenHash: hash.SHA256Hex([]byte(rawTok)), ExpiresAt: &exp}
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

const (
	defaultWriteTicketTTL = 24 * time.Hour
	minWriteTicketTTL     = 5 * time.Minute
	maxWriteTicketTTL     = 7 * 24 * time.Hour
)

func writeTicketTTL(seconds int) time.Duration {
	if seconds <= 0 {
		return defaultWriteTicketTTL
	}
	return min(max(time.Duration(seconds)*time.Second, minWriteTicketTTL), maxWriteTicketTTL)
}

func (h *Handler) requestWriteTicket(r *http.Request, actor *store.AccountRecord, req struct {
	APIID            string `json:"apiId"`
	Environment      string `json:"environment"`
	MaxEstimatedRows int    `json:"maxEstimatedRows"`
	Reason           string `json:"reason"`
	ExpiresInSeconds int    `json:"expiresInSeconds"`
}) (any, error) {
	apiID := strings.TrimSpace(req.APIID)
	if apiID == "" {
		return nil, berr.New(berr.CodeValidationFailed, "apiId is required")
	}
	env := strings.ToLower(strings.TrimSpace(req.Environment))
	if env == "" {
		env = "prod"
	}
	switch env {
	case "dev", "test", "prod":
	default:
		return nil, berr.New(berr.CodeValidationFailed, "environment must be dev, test, or prod")
	}
	if req.MaxEstimatedRows <= 0 {
		return nil, berr.New(berr.CodeValidationFailed, "maxEstimatedRows must be greater than zero")
	}
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		return nil, berr.New(berr.CodeValidationFailed, "reason is required for a write approval request")
	}
	api, err := h.store.GetAPI(r.Context(), apiID)
	if err != nil {
		return nil, err
	}
	if api == nil {
		return nil, berr.New(berr.CodeNotFound, fmt.Sprintf("API %q not found", apiID))
	}
	expiresAt := time.Now().UTC().Add(writeTicketTTL(req.ExpiresInSeconds))
	rec := store.WriteTicketRecord{
		ID: "bsql_wtk_" + httpx.RandomHex(12), APIID: apiID, Environment: env,
		MaxEstimatedRows: req.MaxEstimatedRows, RequestedBy: actor.ID, Reason: reason, ExpiresAt: &expiresAt,
	}
	if err := h.store.CreateWriteTicket(r.Context(), rec); err != nil {
		return nil, err
	}
	if stored, err := h.store.GetWriteTicket(r.Context(), rec.ID); err == nil && stored != nil {
		rec = *stored
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{
		ActorID: actor.ID, Action: "write_ticket.requested", ResourceType: "write_ticket", ResourceID: rec.ID,
		Summary: fmt.Sprintf("Write approval requested for %s (%s, max %d rows): %s", apiID, env, rec.MaxEstimatedRows, reason),
	})
	return rec, nil
}

func (h *Handler) approveWriteTicket(r *http.Request, actor *store.AccountRecord, req struct {
	ExpiresInSeconds int `json:"expiresInSeconds"`
}) (any, error) {
	id := chi.URLParam(r, "id")
	expiresAt := time.Now().UTC().Add(writeTicketTTL(req.ExpiresInSeconds))
	if err := h.store.ApproveWriteTicket(r.Context(), id, actor.ID, expiresAt); err != nil {
		return nil, err
	}
	rec, err := h.store.GetWriteTicket(r.Context(), id)
	if err != nil {
		return nil, err
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{
		ActorID: actor.ID, Action: "write_ticket.approved", ResourceType: "write_ticket", ResourceID: id,
		Summary: fmt.Sprintf("Approved write ticket for %s (%s, max %d rows)", rec.APIID, rec.Environment, rec.MaxEstimatedRows),
	})
	return rec, nil
}

func (h *Handler) revokeWriteTicket(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	id := chi.URLParam(r, "id")
	if err := h.store.RevokeWriteTicket(r.Context(), id); err != nil {
		return nil, err
	}
	rec, err := h.store.GetWriteTicket(r.Context(), id)
	if err != nil {
		return nil, err
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{
		ActorID: actor.ID, Action: "write_ticket.revoked", ResourceType: "write_ticket", ResourceID: id,
		Summary: fmt.Sprintf("Revoked write ticket for %s (%s)", rec.APIID, rec.Environment),
	})
	return rec, nil
}

func (h *Handler) handleSystemInfo(w http.ResponseWriter, _ *http.Request) {
	info := map[string]any{"storeDialect": h.store.Dialect()}
	if pol := h.gov.Policy(); pol != nil {
		info["approvalPolicyVersion"], info["approvalPolicyAdr"], info["approvalPolicyHash"] = pol.Version, pol.ADR, pol.Hash
	}
	if h.sysInfo != nil {
		info["role"], info["mode"], info["wasmWarmupMs"], info["schemaVersion"], info["dataPlaneUrl"] = h.sysInfo.Role(), h.sysInfo.Mode(), h.sysInfo.WasmWarmupMs(), h.sysInfo.SchemaVersion(), h.sysInfo.DataPlaneURL()
	}
	httpx.WriteJSON(w, http.StatusOK, info)
}

func (h *Handler) handleListDatasources(w http.ResponseWriter, r *http.Request) {
	list, err := h.store.ListDatasources(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	items := make([]map[string]any, len(list))
	for i, d := range list {
		items[i] = map[string]any{"id": d.ID, "name": d.Name, "dialect": d.Dialect, "kind": d.Dialect, "environment": d.Environment, "status": d.Status, "ownerTeam": d.OwnerTeam, "hasSecret": true, "createdAt": d.CreatedAt, "updatedAt": d.UpdatedAt}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) upsertDatasource(r *http.Request, actor *store.AccountRecord, req struct{ ID, Name, Dialect, Kind, Environment, ConnectionString, DSN, BaseURL, Path, OwnerTeam string }) (any, error) {
	dialect := httpx.FirstNonEmpty(req.Dialect, req.Kind)
	if req.Name == "" || dialect == "" {
		return nil, berr.New(berr.CodeValidationFailed, "name and dialect/kind are required")
	}
	id := httpx.FirstNonEmpty(req.ID, "ds_"+httpx.RandomHex(6))
	if err := h.store.UpsertDatasource(r.Context(), store.DatasourceRecord{ID: id, Name: req.Name, Dialect: dialect, Environment: httpx.FirstNonEmpty(req.Environment, "dev"), Status: "healthy", OwnerTeam: req.OwnerTeam},
		store.DatasourceConnection{ConnectionString: httpx.FirstNonEmpty(req.ConnectionString, req.DSN, req.BaseURL), RawPath: req.Path}); err != nil {
		return nil, err
	}
	if h.dsRegistry != nil {
		h.dsRegistry.Evict(id)
	}
	if h.execSvc != nil {
		h.execSvc.InvalidateCatalog()
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "datasource.upserted", ResourceType: "datasource", ResourceID: id, Summary: "Datasource configuration updated"})
	rec, _, _ := h.store.GetDatasource(r.Context(), id)
	return rec, nil
}

func (h *Handler) handleListAPIs(w http.ResponseWriter, r *http.Request) {
	apis, err := h.store.ListAPIs(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	releases, err := h.store.ListActiveReleases(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	relByAPI := make(map[string]store.ReleaseRecord, len(releases))
	for _, rel := range releases {
		if cur, ok := relByAPI[rel.APIID]; !ok || rel.ReleaseNo > cur.ReleaseNo {
			relByAPI[rel.APIID] = rel
		}
	}
	items := make([]map[string]any, len(apis))
	for i, a := range apis {
		item := map[string]any{"id": a.ID, "name": a.Name, "ownerTeam": a.OwnerTeam, "ownerId": a.OwnerID, "activeReleaseNo": a.ActiveReleaseNo, "updatedAt": a.UpdatedAt}
		if rel, ok := relByAPI[a.ID]; ok {
			var def any
			_ = json.Unmarshal(rel.DefinitionJSON, &def)
			item["definition"], item["environment"] = def, rel.Environment
		}
		items[i] = item
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) canInspectDefinitions(ctx context.Context, actor *store.AccountRecord) bool {
	return h.hasAnyPerm(ctx, actor, "api:edit", "api:approve", "api:activate")
}

func redactReleaseDefinitions(rels []store.ReleaseRecord) []store.ReleaseRecord {
	for i := range rels {
		rels[i].DefinitionJSON = nil
	}
	return rels
}

func redactCandidateDefinitions(cands []store.CandidateRecord) []store.CandidateRecord {
	for i := range cands {
		cands[i].DefinitionJSON = nil
	}
	return cands
}

func (h *Handler) handleGetAPI(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
	id := chi.URLParam(r, "id")
	apiRec, err := h.store.GetAPI(r.Context(), id)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if apiRec == nil {
		httpx.WriteError(w, r, berr.New(berr.CodeNotFound, fmt.Sprintf("API %q not found", id)))
		return
	}
	lock, _ := h.store.GetEditLock(r.Context(), id)
	rels, _ := h.store.ListReleases(r.Context(), id, r.URL.Query().Get("env"))
	cands, _ := h.store.ListCandidates(r.Context(), id)
	if !h.canInspectDefinitions(r.Context(), actor) {
		rels = redactReleaseDefinitions(rels)
		cands = redactCandidateDefinitions(cands)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"api": apiRec, "lock": lock, "releases": rels, "candidates": cands})
}

func (h *Handler) decideCandidate(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord, decision string) {
	var body struct {
		Comment string `json:"comment"`
	}
	if r.Body != nil {
		_ = httpx.DecodeJSON(w, r, httpx.DefaultMaxJSONBytes, &body)
	}
	cand, err := h.gov.ApproveCandidate(r.Context(), actor, governance.ViaHTTP, chi.URLParam(r, "id"), decision, body.Comment)
	writeRes(w, r, cand, err)
}

func (h *Handler) decideAccessRequest(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord, decision string) {
	var body struct {
		Comment string `json:"comment"`
	}
	if r.Body != nil {
		_ = httpx.DecodeJSON(w, r, httpx.DefaultMaxJSONBytes, &body)
	}
	req, binding, err := h.gov.ReviewAccessRequest(r.Context(), actor, governance.ViaHTTP, chi.URLParam(r, "id"), decision, body.Comment)
	if err == nil && binding != nil && h.execSvc != nil {
		h.execSvc.InvalidateCatalog()
	}
	writeRes(w, r, map[string]any{"request": req, "binding": binding}, err)
}

func (h *Handler) handleCatalogOpenAPI(w http.ResponseWriter, r *http.Request) {
	releases, err := h.store.ListActiveReleases(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	qAPI, qEnv := strings.TrimSpace(r.URL.Query().Get("apiId")), strings.TrimSpace(r.URL.Query().Get("env"))
	contracts := make([]contract.EffectiveContract, 0, len(releases))
	for _, rel := range releases {
		if (qAPI != "" && rel.APIID != qAPI) || (qEnv != "" && rel.Environment != qEnv) {
			continue
		}
		var def contract.APIDefinition
		if json.Unmarshal(rel.DefinitionJSON, &def) != nil {
			continue
		}
		ir, err := contract.CompileCapabilityIR(rel.APIID, def)
		if err != nil {
			continue
		}
		contracts = append(contracts, contract.ProjectEffectiveFields(ir, rel.Environment, nil, 120))
	}
	baseURL := ""
	if h.sysInfo != nil {
		baseURL = strings.TrimRight(strings.TrimSpace(h.sysInfo.DataPlaneURL()), "/")
	}
	if baseURL == "" {
		scheme := "http"
		if r.TLS != nil || (h.trustProxy && strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")) {
			scheme = "https"
		}
		baseURL = scheme + "://" + r.Host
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

func (h *Handler) handleListConsumers(w http.ResponseWriter, r *http.Request) {
	list, err := h.store.ListConsumers(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	var credsByCons map[string][]store.ConsumerCredentialRecord
	if batchStore, ok := h.store.(interface {
		ListAllConsumerCredentials(context.Context) ([]store.ConsumerCredentialRecord, error)
	}); ok {
		if allCreds, err := batchStore.ListAllConsumerCredentials(r.Context()); err == nil {
			credsByCons = make(map[string][]store.ConsumerCredentialRecord, len(list))
			for _, cr := range allCreds {
				credsByCons[cr.ConsumerID] = append(credsByCons[cr.ConsumerID], cr)
			}
		}
	}
	items := make([]map[string]any, len(list))
	for i, c := range list {
		var creds []store.ConsumerCredentialRecord
		if credsByCons != nil {
			creds = credsByCons[c.ID]
		} else {
			creds, _ = h.store.ListConsumerCredentials(r.Context(), c.ID)
		}
		items[i] = map[string]any{"id": c.ID, "name": c.Name, "kind": c.Kind, "team": c.Team, "allowedCidrs": c.AllowedCIDRs, "status": c.Status, "credentials": creds, "createdAt": c.CreatedAt}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) upsertConsumer(r *http.Request, _ *store.AccountRecord, body struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Kind         string   `json:"kind"`
	Team         string   `json:"team"`
	AllowedCIDRs []string `json:"allowedCidrs"`
}) (any, error) {
	if body.Name == "" {
		return nil, berr.New(berr.CodeValidationFailed, "name is required")
	}
	if err := guardrails.ValidateCIDRs(body.AllowedCIDRs); err != nil {
		return nil, err
	}
	var cleanCIDRs []string
	for _, c := range body.AllowedCIDRs {
		if t := strings.TrimSpace(c); t != "" {
			cleanCIDRs = append(cleanCIDRs, t)
		}
	}
	id := httpx.FirstNonEmpty(body.ID, "cons_"+httpx.RandomHex(6))
	if err := h.store.UpsertConsumer(r.Context(), store.ConsumerRecord{ID: id, Name: body.Name, Kind: httpx.FirstNonEmpty(body.Kind, "agent"), Team: body.Team, AllowedCIDRs: cleanCIDRs, Status: "active"}); err != nil {
		return nil, err
	}
	if h.execSvc != nil {
		h.execSvc.InvalidateCatalog()
	}
	return h.store.GetConsumer(r.Context(), id)
}

func (h *Handler) issueCredential(r *http.Request, actor *store.AccountRecord, body struct {
	Name          string `json:"name"`
	ExpiresInDays int    `json:"expiresInDays"`
}) (any, error) {
	consumerID, rawSecret := chi.URLParam(r, "id"), "bsql_c_"+httpx.RandomHex(20)
	var exp *time.Time
	if body.ExpiresInDays > 0 {
		t := time.Now().UTC().Add(time.Duration(body.ExpiresInDays) * 24 * time.Hour)
		exp = &t
	}
	cred := store.ConsumerCredentialRecord{ID: "cred_" + httpx.RandomHex(8), ConsumerID: consumerID, Name: httpx.FirstNonEmpty(body.Name, "default-key"), Prefix: rawSecret[:12], SecretHash: hash.SHA256Hex([]byte(rawSecret)), ExpiresAt: exp}
	if err := h.store.CreateConsumerCredential(r.Context(), cred); err != nil {
		return nil, err
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "consumer.credential_issued", ResourceType: "consumer", ResourceID: consumerID, Summary: "Consumer API key issued"})
	return map[string]any{"credentialId": cred.ID, "token": rawSecret, "prefix": cred.Prefix, "expiresAt": cred.ExpiresAt}, nil
}

func (h *Handler) upsertBinding(r *http.Request, actor *store.AccountRecord, body struct {
	ID              string   `json:"id"`
	ConsumerID      string   `json:"consumerId"`
	APIID           string   `json:"apiId"`
	Environment     string   `json:"environment"`
	AllowedFields   []string `json:"allowedFields"`
	RateLimitPerMin int      `json:"rateLimitPerMin"`
}) (any, error) {
	if body.ConsumerID == "" || body.APIID == "" {
		return nil, berr.New(berr.CodeValidationFailed, "consumerId and apiId are required")
	}
	env, rate := httpx.FirstNonEmpty(body.Environment, "dev"), body.RateLimitPerMin
	if rate <= 0 {
		rate = 120
	}
	if err := h.store.UpsertBinding(r.Context(), store.AccessBindingRecord{ID: httpx.FirstNonEmpty(body.ID, "bind_"+httpx.RandomHex(6)), ConsumerID: body.ConsumerID, APIID: body.APIID, Environment: env, AllowedFields: body.AllowedFields, RateLimitPerMin: rate, ApprovedBy: actor.ID}); err != nil {
		return nil, err
	}
	if h.execSvc != nil {
		h.execSvc.InvalidateCatalog()
	}
	return h.store.GetBinding(r.Context(), body.ConsumerID, body.APIID, env)
}

func (h *Handler) handleListAccounts(w http.ResponseWriter, r *http.Request) {
	list, err := h.store.ListAccounts(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	items := make([]map[string]any, len(list))
	for i := range list {
		items[i] = accountDTO(&list[i])
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

var slugIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,63}$`)

func mapNotFoundErr(err error, msg string) error {
	if errors.Is(err, store.ErrNotFound) {
		return berr.New(berr.CodeNotFound, msg)
	}
	return err
}

func (h *Handler) upsertAccount(r *http.Request, actor *store.AccountRecord, body struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Kind       string   `json:"kind"`
	Roles      []string `json:"roles"`
	Team       string   `json:"team"`
	Department string   `json:"department"`
	Region     string   `json:"region"`
	Status     string   `json:"status"`
	Password   string   `json:"password"`
}) (any, error) {
	id := strings.ToLower(strings.TrimSpace(httpx.FirstNonEmpty(body.ID, "acc_"+httpx.RandomHex(5))))
	name := strings.TrimSpace(body.Name)
	if !slugIDPattern.MatchString(id) || name == "" {
		return nil, berr.New(berr.CodeValidationFailed, "valid slug id and name are required")
	}
	kind := strings.ToLower(httpx.FirstNonEmpty(body.Kind, "human"))
	if kind != "human" && kind != "service" {
		return nil, berr.New(berr.CodeValidationFailed, "kind must be human or service")
	}
	status := strings.ToLower(httpx.FirstNonEmpty(body.Status, "active"))
	if status != "active" && status != "disabled" {
		return nil, berr.New(berr.CodeValidationFailed, "status must be active or disabled")
	}
	if len(body.Roles) == 0 {
		return nil, berr.New(berr.CodeValidationFailed, "at least one role is required")
	}
	validRoles := map[string]bool{}
	for _, br := range governance.BuiltinRoles() {
		validRoles[br.ID] = true
	}
	if custom, err := h.store.ListRoles(r.Context()); err == nil {
		for _, cr := range custom {
			validRoles[cr.ID] = true
		}
	}
	cleanRoles := make([]string, 0, len(body.Roles))
	assignsPlatformAdmin := false
	for _, rl := range body.Roles {
		rl = strings.TrimSpace(rl)
		if !validRoles[rl] {
			return nil, berr.New(berr.CodeValidationFailed, "Unknown role: "+rl)
		}
		if strings.EqualFold(rl, governance.RolePlatformAdmin) || strings.EqualFold(rl, governance.RoleAdmin) {
			assignsPlatformAdmin = true
		}
		cleanRoles = append(cleanRoles, rl)
	}
	if assignsPlatformAdmin && !governance.HasAnyRole(actor) {
		return nil, berr.New(berr.CodeForbidden, "Only platform-admin can assign admin or platform-admin roles")
	}
	pwHash := ""
	if existing, _ := h.store.GetAccount(r.Context(), id); existing != nil {
		pwHash = existing.PasswordHash
	}
	if strings.TrimSpace(body.Password) != "" {
		hPw, err := HashPassword(body.Password)
		if err != nil {
			return nil, err
		}
		pwHash = hPw
	}
	acc := store.AccountRecord{
		ID: id, Name: name, Kind: kind, Roles: cleanRoles,
		Team: strings.TrimSpace(body.Team), Department: strings.TrimSpace(body.Department),
		Region: strings.TrimSpace(body.Region), Status: status, PasswordHash: pwHash,
	}
	if err := h.store.UpsertAccount(r.Context(), acc); err != nil {
		return nil, err
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "account.upserted", ResourceType: "account", ResourceID: id, Summary: fmt.Sprintf("Upserted account %s (%s)", id, strings.Join(cleanRoles, ","))})
	saved, err := h.store.GetAccount(r.Context(), id)
	if err != nil || saved == nil {
		return nil, err
	}
	return accountDTO(saved), nil
}

func (h *Handler) updateAccountStatus(r *http.Request, actor *store.AccountRecord, body struct {
	Status string `json:"status"`
}) (any, error) {
	targetID := strings.TrimSpace(chi.URLParam(r, "id"))
	status := strings.ToLower(strings.TrimSpace(body.Status))
	if status != "active" && status != "disabled" {
		return nil, berr.New(berr.CodeValidationFailed, "status must be active or disabled")
	}
	if targetID == actor.ID && status == "disabled" {
		return nil, berr.New(berr.CodeValidationFailed, "Cannot disable your own active account")
	}
	acc, err := h.store.GetAccount(r.Context(), targetID)
	if err != nil {
		return nil, err
	}
	if acc == nil {
		return nil, berr.New(berr.CodeNotFound, "Account not found")
	}
	acc.Status = status
	if err := h.store.UpsertAccount(r.Context(), *acc); err != nil {
		return nil, err
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "account.status_changed", ResourceType: "account", ResourceID: targetID, Summary: fmt.Sprintf("Account %s status set to %s", targetID, status)})
	return accountDTO(acc), nil
}

func (h *Handler) updateConsumerStatus(r *http.Request, actor *store.AccountRecord, body struct {
	Status string `json:"status"`
}) (any, error) {
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	status := strings.ToLower(strings.TrimSpace(body.Status))
	if status != "active" && status != "disabled" {
		return nil, berr.New(berr.CodeValidationFailed, "status must be active or disabled")
	}
	cons, err := h.store.GetConsumer(r.Context(), id)
	if err != nil {
		return nil, err
	}
	if cons == nil {
		return nil, berr.New(berr.CodeNotFound, "Consumer not found")
	}
	cons.Status = status
	if status == "disabled" {
		now := time.Now().UTC()
		cons.RevokedAt = &now
	} else {
		cons.RevokedAt = nil
	}
	if err := h.store.UpsertConsumer(r.Context(), *cons); err != nil {
		return nil, err
	}
	if h.execSvc != nil {
		h.execSvc.InvalidateCatalog()
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "consumer.status_changed", ResourceType: "consumer", ResourceID: id, Summary: fmt.Sprintf("Consumer %s status set to %s", id, status)})
	return h.store.GetConsumer(r.Context(), id)
}

func (h *Handler) handleListAuthorTokens(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
	targetID := chi.URLParam(r, "id")
	if actor.ID != targetID && (h.gov == nil || !h.gov.HasPermission(r.Context(), actor, "iam:manage")) {
		httpx.WriteError(w, r, berr.New(berr.CodeForbidden, "Cannot view another user's author tokens"))
		return
	}
	items, err := h.store.ListAuthorTokens(r.Context(), targetID)
	writeRes(w, r, map[string]any{"items": items}, err)
}

func (h *Handler) issueAuthorToken(r *http.Request, actor *store.AccountRecord, body struct {
	Name          string `json:"name"`
	ExpiresInDays int    `json:"expiresInDays"`
}) (any, error) {
	targetID := chi.URLParam(r, "id")
	if actor.ID != targetID && (h.gov == nil || !h.gov.HasPermission(r.Context(), actor, "iam:manage")) {
		return nil, berr.New(berr.CodeForbidden, "Cannot issue author tokens for another user")
	}
	target, err := h.store.GetAccount(r.Context(), targetID)
	if err != nil {
		return nil, err
	}
	if target == nil {
		return nil, berr.New(berr.CodeNotFound, "Account not found")
	}
	raw := "bsql_a_" + httpx.RandomHex(20)
	var exp *time.Time
	if body.ExpiresInDays > 0 {
		t := time.Now().UTC().Add(time.Duration(body.ExpiresInDays) * 24 * time.Hour)
		exp = &t
	}
	tok := store.AuthorTokenRecord{
		ID: "atok_" + httpx.RandomHex(8), AccountID: targetID,
		Name: httpx.FirstNonEmpty(body.Name, "cli-token"), Prefix: raw[:12],
		TokenHash: hash.SHA256Hex([]byte(raw)), ExpiresAt: exp,
	}
	if err := h.store.CreateAuthorToken(r.Context(), tok); err != nil {
		return nil, err
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "account.token_issued", ResourceType: "author_token", ResourceID: tok.ID, Summary: fmt.Sprintf("Author token issued for %s", targetID)})
	return map[string]any{"tokenId": tok.ID, "accountId": targetID, "name": tok.Name, "prefix": tok.Prefix, "token": raw, "expiresAt": tok.ExpiresAt}, nil
}

func (h *Handler) revokeAuthorToken(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	id := chi.URLParam(r, "id")
	if h.gov == nil || !h.gov.HasPermission(r.Context(), actor, "iam:manage") {
		owned, err := h.store.ListAuthorTokens(r.Context(), actor.ID)
		if err != nil {
			return nil, err
		}
		isMine := false
		for _, t := range owned {
			if t.ID == id {
				isMine = true
				break
			}
		}
		if !isMine {
			return nil, berr.New(berr.CodeForbidden, "Cannot revoke another user's author token")
		}
	}
	if err := h.store.RevokeAuthorToken(r.Context(), id); err != nil {
		return nil, mapNotFoundErr(err, "Author token not found")
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "account.token_revoked", ResourceType: "author_token", ResourceID: id, Summary: "Author token revoked"})
	return map[string]any{"revoked": true, "id": id}, nil
}

func (h *Handler) revokeCredential(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	id := chi.URLParam(r, "id")
	if err := h.store.RevokeConsumerCredential(r.Context(), id); err != nil {
		return nil, mapNotFoundErr(err, "Consumer credential not found")
	}
	if h.execSvc != nil {
		h.execSvc.InvalidateCatalog()
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "consumer.credential_revoked", ResourceType: "consumer_credential", ResourceID: id, Summary: "Consumer API credential revoked"})
	return map[string]any{"revoked": true, "id": id}, nil
}

func (h *Handler) revokeBinding(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	id := chi.URLParam(r, "id")
	if err := h.store.RevokeBinding(r.Context(), id); err != nil {
		return nil, mapNotFoundErr(err, "Access binding not found")
	}
	if h.execSvc != nil {
		h.execSvc.InvalidateCatalog()
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "binding.revoked", ResourceType: "binding", ResourceID: id, Summary: "Access binding revoked"})
	return map[string]any{"revoked": true, "id": id}, nil
}

func (h *Handler) handleListRoles(w http.ResponseWriter, r *http.Request) {
	custom, err := h.store.ListRoles(r.Context())
	writeRes(w, r, map[string]any{
		"permissions": governance.PermissionCatalog(),
		"builtin":     governance.BuiltinRoles(),
		"custom":      custom,
	}, err)
}

func (h *Handler) upsertRole(r *http.Request, actor *store.AccountRecord, body struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Permissions []string `json:"permissions"`
}) (any, error) {
	id := strings.ToLower(strings.TrimSpace(body.ID))
	name := strings.TrimSpace(body.Name)
	if !slugIDPattern.MatchString(id) || name == "" || len(body.Permissions) == 0 {
		return nil, berr.New(berr.CodeValidationFailed, "valid role id, name, and at least one permission are required")
	}
	for _, br := range governance.BuiltinRoles() {
		if br.ID == id {
			return nil, berr.New(berr.CodeValidationFailed, "Cannot overwrite built-in system role: "+id)
		}
	}
	allowedPerms := map[string]bool{}
	for _, p := range governance.PermissionCatalog() {
		allowedPerms[p.Key] = true
	}
	cleanPerms := make([]string, 0, len(body.Permissions))
	for _, p := range body.Permissions {
		p = strings.TrimSpace(p)
		if !allowedPerms[p] {
			return nil, berr.New(berr.CodeValidationFailed, "Unknown permission key: "+p)
		}
		cleanPerms = append(cleanPerms, p)
	}
	rec := store.RoleRecord{ID: id, Name: name, Description: strings.TrimSpace(body.Description), Permissions: cleanPerms, CreatedBy: actor.ID}
	if err := h.store.UpsertRole(r.Context(), rec); err != nil {
		return nil, err
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "role.upserted", ResourceType: "role", ResourceID: id, Summary: fmt.Sprintf("Upserted custom RBAC role %s", id)})
	return rec, nil
}

func (h *Handler) deleteRole(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	id := chi.URLParam(r, "id")
	if err := h.store.DeleteRole(r.Context(), id); err != nil {
		return nil, mapNotFoundErr(err, "Custom role not found")
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "role.deleted", ResourceType: "role", ResourceID: id, Summary: "Deleted custom RBAC role"})
	return map[string]any{"deleted": true, "id": id}, nil
}

func (h *Handler) handleGetPolicy(w http.ResponseWriter, r *http.Request) {
	pol := h.gov.Policy()
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"policy": pol})
}

func (h *Handler) upsertComponent(r *http.Request, actor *store.AccountRecord, body struct {
	ID          string          `json:"id"`
	Kind        string          `json:"kind"`
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Spec        json.RawMessage `json:"spec"`
}) (any, error) {
	kind := strings.TrimSpace(body.Kind)
	switch kind {
	case "param_schema", "mask_profile", "row_scope", "guardrail_profile":
	default:
		return nil, berr.New(berr.CodeValidationFailed, "kind must be param_schema, mask_profile, row_scope, or guardrail_profile")
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		return nil, berr.New(berr.CodeValidationFailed, "component name is required")
	}
	id := strings.ToLower(strings.TrimSpace(httpx.FirstNonEmpty(body.ID, "comp_"+httpx.RandomHex(6))))
	if !slugIDPattern.MatchString(id) {
		return nil, berr.New(berr.CodeValidationFailed, "component id must be lowercase alphanumeric slug")
	}
	spec := bytesTrimOrEmpty(body.Spec)
	if len(spec) == 0 {
		spec = json.RawMessage(`{}`)
	}
	if !json.Valid(spec) {
		return nil, berr.New(berr.CodeValidationFailed, "component spec must be valid JSON")
	}
	rec := store.ComponentRecord{ID: id, Kind: kind, Name: name, Description: strings.TrimSpace(body.Description), SpecJSON: spec, CreatedBy: actor.ID}
	if err := h.store.UpsertComponent(r.Context(), rec); err != nil {
		return nil, err
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "component.upserted", ResourceType: "component", ResourceID: id, Summary: fmt.Sprintf("Upserted %s component %s", kind, id)})
	return h.store.GetComponent(r.Context(), id)
}

func (h *Handler) deleteComponent(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	id := chi.URLParam(r, "id")
	if err := h.store.DeleteComponent(r.Context(), id); err != nil {
		return nil, mapNotFoundErr(err, "Component not found")
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "component.deleted", ResourceType: "component", ResourceID: id, Summary: "Deleted API component"})
	return map[string]any{"deleted": true, "id": id}, nil
}

func bytesTrimOrEmpty(raw json.RawMessage) json.RawMessage {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" {
		return nil
	}
	return json.RawMessage(s)
}

func (h *Handler) validateWebhookURL(rawURL string) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return berr.New(berr.CodeValidationFailed, "Webhook URL must use http or https scheme with a valid host")
	}
	if h.dsRegistry != nil && h.dsRegistry.NetGuard() != nil {
		return h.dsRegistry.NetGuard().ValidateHost(u.Hostname())
	}
	return nil
}

func (h *Handler) upsertWebhook(r *http.Request, actor *store.AccountRecord, body struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	URL     string   `json:"url"`
	Events  []string `json:"events"`
	Secret  string   `json:"secret"`
	Enabled *bool    `json:"enabled"`
}) (any, error) {
	if strings.TrimSpace(body.Name) == "" {
		return nil, berr.New(berr.CodeValidationFailed, "webhook name is required")
	}
	if err := h.validateWebhookURL(body.URL); err != nil {
		return nil, err
	}
	id := strings.ToLower(strings.TrimSpace(httpx.FirstNonEmpty(body.ID, "wh_"+httpx.RandomHex(6))))
	if !slugIDPattern.MatchString(id) {
		return nil, berr.New(berr.CodeValidationFailed, "webhook id must be lowercase alphanumeric slug")
	}
	enabled := body.Enabled == nil || *body.Enabled
	events := body.Events
	if len(events) == 0 {
		events = []string{"*"}
	}
	rec := store.WebhookRecord{
		ID: id, Name: strings.TrimSpace(body.Name), URL: strings.TrimSpace(body.URL),
		Events: events, Secret: body.Secret, Enabled: enabled, CreatedBy: actor.ID,
	}
	if err := h.store.UpsertWebhook(r.Context(), rec); err != nil {
		return nil, err
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "webhook.upserted", ResourceType: "webhook", ResourceID: id, Summary: fmt.Sprintf("Configured webhook %s -> %s", id, rec.URL)})
	saved, err := h.store.GetWebhook(r.Context(), id)
	if saved != nil {
		saved.Secret = ""
	}
	return saved, err
}

func (h *Handler) deleteWebhook(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	id := chi.URLParam(r, "id")
	if err := h.store.DeleteWebhook(r.Context(), id); err != nil {
		return nil, mapNotFoundErr(err, "Webhook not found")
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "webhook.deleted", ResourceType: "webhook", ResourceID: id, Summary: "Deleted outbound webhook"})
	return map[string]any{"deleted": true, "id": id}, nil
}

func (h *Handler) testWebhook(r *http.Request, _ *store.AccountRecord, _ struct{}) (any, error) {
	if h.webhookDisp == nil {
		return nil, berr.New(berr.CodeExecutionFailed, "Webhook dispatcher is not active")
	}
	id := chi.URLParam(r, "id")
	status, err := h.webhookDisp.SendTest(r.Context(), id)
	if err != nil {
		return nil, mapNotFoundErr(err, "Webhook not found")
	}
	return map[string]any{"delivered": true, "status": status, "id": id}, nil
}

func (h *Handler) handleListInvocations(w http.ResponseWriter, r *http.Request) {
	if h.execSvc != nil {
		h.execSvc.FlushInvocations()
	}
	limit := 100
	if n, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && n > 0 && n <= 500 {
		limit = n
	}
	items, err := h.store.ListInvocations(r.Context(), r.URL.Query().Get("apiId"), limit)
	writeRes(w, r, map[string]any{"items": items}, err)
}

func (h *Handler) handleListAudit(w http.ResponseWriter, r *http.Request) {
	items, err := h.store.ListAuditEvents(r.Context(), 200)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	var verifyErr error
	forceFull := r.URL.Query().Get("full") == "true" || len(items) < 200
	if !forceFull {
		if fv, ok := h.store.(interface{ VerifyAuditChainFast(context.Context) error }); ok {
			verifyErr = fv.VerifyAuditChainFast(r.Context())
		} else {
			verifyErr = h.store.VerifyAuditChain(r.Context())
		}
	} else {
		verifyErr = h.store.VerifyAuditChain(r.Context())
	}
	resp := map[string]any{"verified": verifyErr == nil, "count": len(items), "items": items}
	if verifyErr != nil {
		resp["verifyError"] = verifyErr.Error()
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

func (h *Handler) handleSSEEvents(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	if h.closeCh != nil {
		go func() {
			select {
			case <-h.closeCh:
				cancel()
			case <-ctx.Done():
			}
		}()
	}
	ch, err := h.store.EventBus().Subscribe(ctx)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	flusher, canFlush := w.(http.Flusher)
	flush := func() {
		if canFlush {
			flusher.Flush()
		}
	}
	_, _ = w.Write([]byte(": bastionsql-events-ready\n\n"))
	flush()
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-h.closeCh:
			return
		case <-ticker.C:
			_, _ = w.Write([]byte(": keepalive\n\n"))
			flush()
		case ev, ok := <-ch:
			if !ok {
				return
			}
			b, _ := json.Marshal(ev)
			_, _ = fmt.Fprintf(w, "event: domain\ndata: %s\n\n", b)
			flush()
		}
	}
}

func accountDTO(a *store.AccountRecord) map[string]any {
	if a == nil {
		return nil
	}
	return map[string]any{"id": a.ID, "name": a.Name, "kind": a.Kind, "roles": a.Roles, "team": a.Team, "department": a.Department, "region": a.Region, "status": a.Status}
}
