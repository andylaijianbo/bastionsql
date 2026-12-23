package httpcontrol

import (
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/bastionsql/bastionsql/internal/kernel/authn"
	"github.com/bastionsql/bastionsql/internal/kernel/ids"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/surface/httpx"
)

type oauthClient struct {
	ID           string
	Secret       string
	RedirectURIs []string
	Name         string
}

type oauthCode struct {
	ClientID    string
	ConsumerID  string
	AccountID   string
	RedirectURI string
	Challenge   string
	Scopes      []string
	ExpiresAt   time.Time
	Resource    string
}

type oauthState struct {
	mu      sync.Mutex
	clients map[string]oauthClient
	codes   map[string]oauthCode
}

func newOAuthState() *oauthState {
	return &oauthState{clients: make(map[string]oauthClient), codes: make(map[string]oauthCode)}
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
	for _, raw := range body.RedirectURIs {
		if !validOAuthRedirectURI(raw) {
			writeOAuthError(w, http.StatusBadRequest, "invalid_redirect_uri", "Redirect URIs must be https or loopback http URLs")
			return
		}
	}
	clientID, err := randomOAuthSecret("bsql_client_")
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not create client")
		return
	}
	secret, err := randomOAuthSecret("bsql_secret_")
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not create client")
		return
	}
	client := oauthClient{ID: clientID, Secret: authn.HashToken(secret), RedirectURIs: body.RedirectURIs, Name: strings.TrimSpace(body.ClientName)}
	h.oauth.mu.Lock()
	h.oauth.clients[clientID] = client
	h.oauth.mu.Unlock()
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{
		"client_id": clientID, "client_secret": secret, "client_name": client.Name,
		"redirect_uris": body.RedirectURIs, "token_endpoint_auth_method": "client_secret_basic",
		"grant_types": []string{"authorization_code", "client_credentials"}, "response_types": []string{"code"},
	})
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
	code, err := randomOAuthSecret("")
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not create authorization code")
		return
	}
	now := time.Now().UTC()
	h.oauth.mu.Lock()
	for key, value := range h.oauth.codes {
		if now.After(value.ExpiresAt) {
			delete(h.oauth.codes, key)
		}
	}
	if len(h.oauth.codes) >= 2048 {
		clear(h.oauth.codes)
	}
	h.oauth.codes[code] = oauthCode{ClientID: client.ID, ConsumerID: consumer.ID, AccountID: acc.ID, RedirectURI: redirectURI, Challenge: challenge, Scopes: scopes, ExpiresAt: now.Add(5 * time.Minute), Resource: q.Get("resource")}
	h.oauth.mu.Unlock()
	target, _ := url.Parse(redirectURI)
	targetQuery := target.Query()
	targetQuery.Set("code", code)
	if state := q.Get("state"); state != "" {
		targetQuery.Set("state", state)
	}
	target.RawQuery = targetQuery.Encode()
	http.Redirect(w, r, target.String(), http.StatusFound)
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
		h.issueOAuthResponse(w, r, consumer.ID, clientID, scopes)
	case "authorization_code":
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
		if base64.RawURLEncoding.EncodeToString(sum[:]) != entry.Challenge {
			writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "PKCE verification failed")
			return
		}
		h.issueOAuthResponse(w, r, entry.ConsumerID, clientID, entry.Scopes)
	default:
		writeOAuthError(w, http.StatusBadRequest, "unsupported_grant_type", "Supported grants are client_credentials and authorization_code")
	}
}

func (h *Handler) issueOAuthResponse(w http.ResponseWriter, r *http.Request, consumerID, clientID string, scopes []string) {
	token, expiresIn, err := h.execSvc.IssueOAuthToken(consumerID, clientID, scopes, time.Hour)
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
	h.oauth.mu.Lock()
	defer h.oauth.mu.Unlock()
	c, ok := h.oauth.clients[id]
	return c, ok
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
