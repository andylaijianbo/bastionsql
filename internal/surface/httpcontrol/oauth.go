package httpcontrol

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"html"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/bastionsql/bastionsql/internal/kernel/authn"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/ids"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/surface/httpx"
)

const (
	maxOAuthClients          = 512
	oauthClientTTL           = 24 * time.Hour
	maxOAuthCodes            = 2048
	oauthCodeTTL             = 5 * time.Minute
	maxOAuthConsents         = 2048
	oauthConsentTTL          = 5 * time.Minute
	maxOIDCStates            = 1024
	oauthRegisterRatePerMin  = 20
	maxOAuthAuthorizeFormLen = 64 * 1024
)

type oauthClient struct {
	ID           string
	Secret       string
	AuthMethod   string
	RedirectURIs []string
	Name         string
	CreatedAt    time.Time
	ExpiresAt    time.Time
}

type oauthCode struct {
	ClientID    string
	ConsumerID  string
	AccountID   string
	RedirectURI string
	Challenge   string
	Scopes      []string
	Resource    string
	CreatedAt   time.Time
	ExpiresAt   time.Time
}

type oauthConsent struct {
	ClientID    string
	ClientName  string
	ConsumerID  string
	AccountID   string
	RedirectURI string
	Challenge   string
	Scopes      []string
	Resource    string
	State       string
	CreatedAt   time.Time
	ExpiresAt   time.Time
}

type oauthState struct {
	mu       sync.Mutex
	clients  map[string]oauthClient
	codes    map[string]oauthCode
	consents map[string]oauthConsent
}

func newOAuthState() *oauthState {
	return &oauthState{
		clients:  make(map[string]oauthClient),
		codes:    make(map[string]oauthCode),
		consents: make(map[string]oauthConsent),
	}
}

func evictExpiredAndOldest[T any](m map[string]T, maxEntries int, now time.Time, createdAt func(T) time.Time, expiresAt func(T) time.Time) {
	for k, v := range m {
		exp := expiresAt(v)
		if !exp.IsZero() && now.After(exp) {
			delete(m, k)
		}
	}
	if maxEntries <= 0 {
		return
	}
	for len(m) >= maxEntries {
		var oldestKey string
		var oldestTime time.Time
		first := true
		for k, v := range m {
			t := createdAt(v)
			if first || t.Before(oldestTime) || (t.Equal(oldestTime) && k < oldestKey) {
				oldestKey = k
				oldestTime = t
				first = false
			}
		}
		if first {
			break
		}
		delete(m, oldestKey)
	}
}

func (h *Handler) handleProtectedResourceMetadata(w http.ResponseWriter, r *http.Request) {
	base := h.oauthBaseURL(r)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"resource":                 base + "/mcp",
		"authorization_servers":    []string{base},
		"scopes_supported":         []string{"api:*"},
		"bearer_methods_supported": []string{"header"},
	})
}

func (h *Handler) handleAuthorizationServerMetadata(w http.ResponseWriter, r *http.Request) {
	base := h.oauthBaseURL(r)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"issuer":                                base,
		"authorization_endpoint":                base + "/oauth/authorize",
		"token_endpoint":                        base + "/oauth/token",
		"registration_endpoint":                 base + "/oauth/register",
		"response_types_supported":              []string{"code"},
		"grant_types_supported":                 []string{"authorization_code", "client_credentials"},
		"code_challenge_methods_supported":      []string{"S256"},
		"token_endpoint_auth_methods_supported": []string{"client_secret_basic", "client_secret_post", "none"},
	})
}

func (h *Handler) handleOAuthRegister(w http.ResponseWriter, r *http.Request) {
	if h.loginLimiter != nil {
		clientIP := httpx.ExtractClientIP(r, h.trustProxy)
		if clientIP == "" {
			clientIP = r.RemoteAddr
		}
		if err := h.loginLimiter.Allow(r.Context(), "oauthreg:"+clientIP, oauthRegisterRatePerMin); err != nil {
			w.Header().Set("Retry-After", "60")
			writeOAuthError(w, http.StatusTooManyRequests, "temporarily_unavailable", "Too many client registration requests")
			return
		}
	}
	var body struct {
		ClientName              string   `json:"client_name"`
		RedirectURIs            []string `json:"redirect_uris"`
		TokenEndpointAuthMethod string   `json:"token_endpoint_auth_method"`
	}
	if err := httpx.DecodeJSON(w, r, httpx.DefaultMaxJSONBytes, &body); err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_client_metadata", "Request body must be a JSON object")
		return
	}
	if len(body.RedirectURIs) == 0 || len(body.RedirectURIs) > 8 {
		writeOAuthError(w, http.StatusBadRequest, "invalid_redirect_uri", "One to eight redirect_uris are required")
		return
	}
	redirectURIs := make([]string, len(body.RedirectURIs))
	for i, raw := range body.RedirectURIs {
		if !validOAuthRedirectURI(raw) {
			writeOAuthError(w, http.StatusBadRequest, "invalid_redirect_uri", "Redirect URIs must be https or loopback http URLs")
			return
		}
		redirectURIs[i] = raw
	}
	authMethod := strings.ToLower(strings.TrimSpace(body.TokenEndpointAuthMethod))
	if authMethod == "" {
		authMethod = "client_secret_basic"
	}
	switch authMethod {
	case "none", "client_secret_basic", "client_secret_post":
	default:
		writeOAuthError(w, http.StatusBadRequest, "invalid_client_metadata", "Unsupported token_endpoint_auth_method")
		return
	}
	clientID, err := randomOAuthSecret(authn.OAuthClientIDPrefix)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not create client")
		return
	}
	var secret, secretHash string
	grantTypes := []string{"authorization_code"}
	if authMethod != "none" {
		secret, err = randomOAuthSecret(authn.OAuthClientSecretPrefix)
		if err != nil {
			writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not create client")
			return
		}
		secretHash = authn.HashToken(secret)
		grantTypes = append(grantTypes, "client_credentials")
	}
	now := time.Now().UTC()
	client := oauthClient{
		ID:           clientID,
		Secret:       secretHash,
		AuthMethod:   authMethod,
		RedirectURIs: redirectURIs,
		Name:         strings.TrimSpace(body.ClientName),
		CreatedAt:    now,
		ExpiresAt:    now.Add(oauthClientTTL),
	}
	h.oauth.mu.Lock()
	evictExpiredAndOldest(
		h.oauth.clients,
		maxOAuthClients,
		now,
		func(c oauthClient) time.Time { return c.CreatedAt },
		func(c oauthClient) time.Time { return c.ExpiresAt },
	)
	h.oauth.clients[clientID] = client
	h.oauth.mu.Unlock()

	resp := map[string]any{
		"client_id":                  clientID,
		"client_name":                client.Name,
		"redirect_uris":              redirectURIs,
		"token_endpoint_auth_method": authMethod,
		"grant_types":                grantTypes,
		"response_types":             []string{"code"},
	}
	if secret != "" {
		resp["client_secret"] = secret
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusCreated, resp)
}

func (h *Handler) handleOAuthAuthorize(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if q.Get("response_type") != "code" {
		writeOAuthError(w, http.StatusBadRequest, "unsupported_response_type", "response_type must be code")
		return
	}
	client, ok := h.oauthClient(q.Get("client_id"))
	if !ok {
		writeOAuthError(w, http.StatusBadRequest, "invalid_client", "Unknown client_id")
		return
	}
	redirectURI := q.Get("redirect_uri")
	if !containsString(client.RedirectURIs, redirectURI) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_redirect_uri", "redirect_uri is not registered for this client")
		return
	}
	challenge := strings.TrimSpace(q.Get("code_challenge"))
	if challenge == "" || !strings.EqualFold(q.Get("code_challenge_method"), "S256") {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "PKCE with S256 is required")
		return
	}
	resource, ok := h.validateOAuthResource(r, q.Get("resource"))
	if !ok {
		writeOAuthError(w, http.StatusBadRequest, "invalid_target", "resource must match this server or its /mcp endpoint")
		return
	}
	acc, _, bErr := h.resolveAuth(r)
	if bErr != nil {
		writeOAuthError(w, http.StatusUnauthorized, "login_required", "Sign in to BastionSQL before authorizing an MCP client")
		return
	}
	consumerID := strings.TrimSpace(q.Get("consumer_id"))
	consumer, err := h.store.GetConsumer(r.Context(), consumerID)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not load consumer")
		return
	}
	if consumer == nil || consumer.RevokedAt != nil || !strings.EqualFold(consumer.Status, store.StatusActive) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "consumer_id is unknown or inactive")
		return
	}
	if !h.hasAnyPerm(r.Context(), acc, rbac.PermConsumerManage) && (acc.Team == "" || !strings.EqualFold(acc.Team, consumer.Team)) {
		writeOAuthError(w, http.StatusForbidden, "access_denied", "This account cannot authorize the requested consumer")
		return
	}
	allowed, err := h.execSvc.ConsumerScopes(r.Context(), consumer.ID)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not load consumer scopes")
		return
	}
	scopes, ok := narrowScopes(q.Get("scope"), allowed)
	if !ok {
		writeOAuthError(w, http.StatusBadRequest, "invalid_scope", "Requested scope is not granted to this consumer")
		return
	}
	consentToken, err := randomOAuthSecret("")
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not create consent request")
		return
	}
	now := time.Now().UTC()
	entry := oauthConsent{
		ClientID:    client.ID,
		ClientName:  client.Name,
		ConsumerID:  consumer.ID,
		AccountID:   acc.ID,
		RedirectURI: redirectURI,
		Challenge:   challenge,
		Scopes:      append([]string(nil), scopes...),
		Resource:    resource,
		State:       q.Get("state"),
		CreatedAt:   now,
		ExpiresAt:   now.Add(oauthConsentTTL),
	}
	h.oauth.mu.Lock()
	evictExpiredAndOldest(
		h.oauth.consents,
		maxOAuthConsents,
		now,
		func(v oauthConsent) time.Time { return v.CreatedAt },
		func(v oauthConsent) time.Time { return v.ExpiresAt },
	)
	h.oauth.consents[consentToken] = entry
	h.oauth.mu.Unlock()

	renderOAuthConsentPage(w, consentToken, entry)
}

func (h *Handler) handleOAuthAuthorizeDecision(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxOAuthAuthorizeFormLen)
	if err := r.ParseForm(); err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "Malformed form body")
		return
	}
	acc, bErr := h.resolveOAuthSessionAccount(r)
	if bErr != nil {
		writeOAuthError(w, http.StatusUnauthorized, "login_required", "Sign in to BastionSQL before authorizing an MCP client")
		return
	}
	consentToken := strings.TrimSpace(r.Form.Get("consent_token"))
	if consentToken == "" {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "Missing consent_token")
		return
	}
	decision := strings.ToLower(strings.TrimSpace(r.Form.Get("decision")))
	if decision != "approve" && decision != "deny" {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "decision must be approve or deny")
		return
	}
	now := time.Now().UTC()
	h.oauth.mu.Lock()
	entry, ok := h.oauth.consents[consentToken]
	if !ok || now.After(entry.ExpiresAt) {
		delete(h.oauth.consents, consentToken)
		h.oauth.mu.Unlock()
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "Consent request is invalid or expired")
		return
	}
	if entry.AccountID != acc.ID {
		h.oauth.mu.Unlock()
		writeOAuthError(w, http.StatusForbidden, "access_denied", "Signed-in account does not match the consent request")
		return
	}
	delete(h.oauth.consents, consentToken)
	h.oauth.mu.Unlock()

	target, err := url.Parse(entry.RedirectURI)
	if err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_redirect_uri", "Invalid redirect URI")
		return
	}
	targetQuery := target.Query()
	if entry.State != "" {
		targetQuery.Set("state", entry.State)
	}
	if decision == "deny" {
		targetQuery.Set("error", "access_denied")
		target.RawQuery = targetQuery.Encode()
		w.Header().Set("Cache-Control", "no-store")
		http.Redirect(w, r, target.String(), http.StatusFound)
		return
	}

	code, err := randomOAuthSecret("")
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not create authorization code")
		return
	}
	h.oauth.mu.Lock()
	evictExpiredAndOldest(
		h.oauth.codes,
		maxOAuthCodes,
		now,
		func(v oauthCode) time.Time { return v.CreatedAt },
		func(v oauthCode) time.Time { return v.ExpiresAt },
	)
	h.oauth.codes[code] = oauthCode{
		ClientID:    entry.ClientID,
		ConsumerID:  entry.ConsumerID,
		AccountID:   entry.AccountID,
		RedirectURI: entry.RedirectURI,
		Challenge:   entry.Challenge,
		Scopes:      entry.Scopes,
		Resource:    entry.Resource,
		CreatedAt:   now,
		ExpiresAt:   now.Add(oauthCodeTTL),
	}
	h.oauth.mu.Unlock()

	targetQuery.Set("code", code)
	target.RawQuery = targetQuery.Encode()
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, target.String(), http.StatusFound)
}

func (h *Handler) resolveOAuthSessionAccount(r *http.Request) (*store.AccountRecord, *berr.BastionError) {
	if tok := httpx.ExtractBearerToken(r); tok != "" {
		if authn.IsConsumerToken(tok) {
			return nil, berr.New(berr.CodeForbidden, "Consumer credentials (bsql_c_*) cannot access the Control Plane")
		}
		acc, err := h.store.AuthenticateAuthorByTokenHash(r.Context(), authn.HashToken(tok))
		if err != nil {
			return nil, berr.Internal(berr.CodeExecutionFailed, "Authenticate author token", err)
		}
		if !acc.IsActive() {
			return nil, berr.New(berr.CodeUnauthenticated, "Invalid, disabled, or expired author token")
		}
		return acc, nil
	}
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		return nil, berr.New(berr.CodeUnauthenticated, "Control plane session or author bearer token required")
	}
	sess, err := h.store.GetSession(r.Context(), cookie.Value)
	if err != nil {
		return nil, berr.Internal(berr.CodeExecutionFailed, "Load session", err)
	}
	if sess == nil || (!sess.ExpiresAt.IsZero() && time.Now().UTC().After(sess.ExpiresAt)) {
		return nil, berr.New(berr.CodeUnauthenticated, "Session expired or invalid")
	}
	acc, err := h.store.GetAccount(r.Context(), sess.AccountID)
	if err != nil {
		return nil, berr.Internal(berr.CodeExecutionFailed, "Load account", err)
	}
	if !acc.IsActive() {
		return nil, berr.New(berr.CodeUnauthenticated, "Account unavailable")
	}
	return acc, nil
}

func renderOAuthConsentPage(w http.ResponseWriter, consentToken string, entry oauthConsent) {
	clientLabel := strings.TrimSpace(entry.ClientName)
	if clientLabel == "" {
		clientLabel = entry.ClientID
	}
	scopesLabel := strings.Join(entry.Scopes, " ")
	if scopesLabel == "" {
		scopesLabel = "none"
	}
	var resourceRow string
	if entry.Resource != "" {
		resourceRow = fmt.Sprintf("<dt>Resource</dt><dd>%s</dd>", html.EscapeString(entry.Resource))
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "frame-ancestors 'none'; default-src 'none'; style-src 'unsafe-inline'")
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprintf(w, `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize %s</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;background:#f5f6f8;color:#111827;margin:0;padding:32px 16px}
main{max-width:480px;margin:40px auto;background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:24px;box-shadow:0 4px 16px rgba(0,0,0,.06)}
h1{font-size:20px;margin:0 0 8px}
p{color:#4b5563;font-size:14px;line-height:1.5;margin:0 0 16px}
dl{background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin:0 0 20px;font-size:13px}
dt{font-weight:600;color:#374151;margin-top:8px}
dt:first-child{margin-top:0}
dd{margin:2px 0 0;color:#111827;word-break:break-all}
.actions{display:flex;gap:12px;justify-content:flex-end}
button{padding:10px 16px;border-radius:6px;font-size:14px;font-weight:600;cursor:pointer;border:1px solid #d1d5db;background:#fff;color:#111827}
button.approve{background:#111827;border-color:#111827;color:#fff}
</style>
</head>
<body>
<main>
<h1>Authorize client access</h1>
<p><strong>%s</strong> is requesting access to BastionSQL on your behalf. Review the details before approving.</p>
<dl>
<dt>Client</dt><dd>%s</dd>
<dt>Redirect URI</dt><dd>%s</dd>
<dt>Consumer ID</dt><dd>%s</dd>
<dt>Scopes</dt><dd>%s</dd>
%s
</dl>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="consent_token" value="%s">
<div class="actions">
<button type="submit" name="decision" value="deny">Deny</button>
<button type="submit" name="decision" value="approve" class="approve">Approve</button>
</div>
</form>
</main>
</body>
</html>
`,
		html.EscapeString(clientLabel),
		html.EscapeString(clientLabel),
		html.EscapeString(clientLabel),
		html.EscapeString(entry.RedirectURI),
		html.EscapeString(entry.ConsumerID),
		html.EscapeString(scopesLabel),
		resourceRow,
		html.EscapeString(consentToken),
	)
}

func (h *Handler) handleOAuthToken(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseForm(); err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "Malformed form body")
		return
	}
	grantType := r.Form.Get("grant_type")
	clientID, clientSecret := oauthClientCredentials(r)
	switch grantType {
	case "client_credentials":
		consumer, err := h.execSvc.AuthenticateConsumer(r.Context(), clientSecret)
		if err != nil || clientID == "" || consumer.ID != clientID {
			writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "client_id and client_secret do not identify an active consumer")
			return
		}
		resource, ok := h.validateOAuthResource(r, r.Form.Get("resource"))
		if !ok {
			writeOAuthError(w, http.StatusBadRequest, "invalid_target", "resource must match this server or its /mcp endpoint")
			return
		}
		allowed, err := h.execSvc.ConsumerScopes(r.Context(), consumer.ID)
		if err != nil {
			writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not load consumer scopes")
			return
		}
		scopes, ok := narrowScopes(r.Form.Get("scope"), allowed)
		if !ok {
			writeOAuthError(w, http.StatusBadRequest, "invalid_scope", "Requested scope is not granted to this consumer")
			return
		}
		h.issueOAuthResponse(w, consumer.ID, clientID, scopes, resource)
	case "authorization_code":
		client, ok := h.oauthClient(clientID)
		if !ok {
			writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "Unknown client_id")
			return
		}
		if client.AuthMethod != "none" {
			gotHash := authn.HashToken(clientSecret)
			if clientSecret == "" || client.Secret == "" || subtle.ConstantTimeCompare([]byte(gotHash), []byte(client.Secret)) != 1 {
				writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "Invalid client credentials")
				return
			}
		}
		code := strings.TrimSpace(r.Form.Get("code"))
		verifier := strings.TrimSpace(r.Form.Get("code_verifier"))
		redirectURI := strings.TrimSpace(r.Form.Get("redirect_uri"))
		h.oauth.mu.Lock()
		entry, ok := h.oauth.codes[code]
		delete(h.oauth.codes, code)
		h.oauth.mu.Unlock()
		if !ok || time.Now().UTC().After(entry.ExpiresAt) || entry.ClientID != clientID || entry.RedirectURI != redirectURI {
			writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "Authorization code is invalid or expired")
			return
		}
		sum := sha256.Sum256([]byte(verifier))
		if subtle.ConstantTimeCompare([]byte(base64.RawURLEncoding.EncodeToString(sum[:])), []byte(entry.Challenge)) != 1 {
			writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "PKCE verification failed")
			return
		}
		resource := entry.Resource
		if rawRes := strings.TrimSpace(r.Form.Get("resource")); rawRes != "" {
			normRes, valid := h.validateOAuthResource(r, rawRes)
			if !valid || (entry.Resource != "" && normRes != entry.Resource) {
				writeOAuthError(w, http.StatusBadRequest, "invalid_target", "resource does not match authorized target")
				return
			}
			resource = normRes
		}
		h.issueOAuthResponse(w, entry.ConsumerID, clientID, entry.Scopes, resource)
	default:
		writeOAuthError(w, http.StatusBadRequest, "unsupported_grant_type", "Supported grants are client_credentials and authorization_code")
	}
}

func (h *Handler) issueOAuthResponse(w http.ResponseWriter, consumerID, clientID string, scopes []string, audience string) {
	token, expiresIn, err := h.execSvc.IssueOAuthTokenWithAudience(consumerID, clientID, scopes, time.Hour, audience)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not issue access token")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"access_token": token, "token_type": "Bearer", "expires_in": expiresIn, "scope": strings.Join(scopes, " "),
	})
}

func (h *Handler) oauthClient(id string) (oauthClient, bool) {
	now := time.Now().UTC()
	h.oauth.mu.Lock()
	defer h.oauth.mu.Unlock()
	c, ok := h.oauth.clients[id]
	if !ok {
		return oauthClient{}, false
	}
	if !c.ExpiresAt.IsZero() && now.After(c.ExpiresAt) {
		delete(h.oauth.clients, id)
		return oauthClient{}, false
	}
	return c, true
}

func (h *Handler) validateOAuthResource(r *http.Request, raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", true
	}
	normRes, ok := normalizeOAuthResource(raw)
	if !ok {
		return "", false
	}
	normBase, ok := normalizeOAuthResource(h.oauthBaseURL(r))
	if !ok {
		return "", false
	}
	if normRes == normBase || normRes == normBase+"/mcp" {
		return normRes, true
	}
	return "", false
}

func normalizeOAuthResource(raw string) (string, bool) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.Fragment != "" || u.RawQuery != "" || u.User != nil {
		return "", false
	}
	path := strings.TrimRight(u.Path, "/")
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host) + path, true
}

func (h *Handler) oauthBaseURL(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if h.trustProxy {
		if proto := strings.TrimSpace(text.FirstNonEmpty(text.SplitCSV(r.Header.Get("X-Forwarded-Proto"))...)); proto != "" {
			scheme = proto
		}
	}
	return scheme + "://" + r.Host
}

func oauthClientCredentials(r *http.Request) (string, string) {
	if user, pass, ok := r.BasicAuth(); ok {
		return strings.TrimSpace(user), strings.TrimSpace(pass)
	}
	return strings.TrimSpace(r.Form.Get("client_id")), strings.TrimSpace(r.Form.Get("client_secret"))
}

func writeOAuthError(w http.ResponseWriter, status int, code, description string) {
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, status, map[string]any{"error": code, "error_description": description})
}

func randomOAuthSecret(prefix string) (string, error) {
	return prefix + ids.Hex(32), nil
}

func validOAuthRedirectURI(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.Fragment != "" {
		return false
	}
	if u.Scheme == "https" {
		return true
	}
	if u.Scheme == "http" {
		host := strings.ToLower(u.Hostname())
		return host == "127.0.0.1" || host == "localhost" || host == "::1"
	}
	return false
}

func containsString(values []string, want string) bool {
	for _, v := range values {
		if v == want {
			return true
		}
	}
	return false
}

func narrowScopes(raw string, allowed []string) ([]string, bool) {
	if len(allowed) == 0 {
		return nil, true
	}
	requested := strings.Fields(raw)
	if len(requested) == 0 {
		return allowed, true
	}
	allowedSet := map[string]bool{}
	for _, scope := range allowed {
		allowedSet[scope] = true
	}
	for _, scope := range requested {
		if scope == "*" {
			return allowed, true
		}
		if !allowedSet[scope] {
			return nil, false
		}
	}
	return requested, true
}
