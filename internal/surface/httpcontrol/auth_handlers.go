package httpcontrol

import (
	"context"
	"crypto/subtle"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/engine/guardrails"
	"github.com/bastionsql/bastionsql/internal/kernel/authn"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/kernel/ids"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
	"github.com/bastionsql/bastionsql/internal/surface/httpx"
)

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
		_ = h.store.RevokeAuthorToken(ctx, tokRec.ID, tokRec.AccountID)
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
