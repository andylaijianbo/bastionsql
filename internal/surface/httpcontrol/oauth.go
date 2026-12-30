package httpcontrol

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"html"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
)

const (
	maxOAuthClients          = 512
	oauthClientTTL           = 24 * time.Hour
	oauthCodeTTL             = 5 * time.Minute
	oauthConsentTTL          = 5 * time.Minute
	oauthRegisterRatePerMin  = 20
	maxOAuthAuthorizeFormLen = 64 * 1024
)

func (h *Handler) handleProtectedResourceMetadata(w http.ResponseWriter, r *http.Request) {
	base := h.oauthBaseURL(r)
	httpx.WriteJSON(w, http.StatusOK, httpx.ProtectedResourceMetadata(base, base))
}

func (h *Handler) handleAuthorizationServerMetadata(w http.ResponseWriter, r *http.Request) {
	httpx.WriteJSON(w, http.StatusOK, httpx.AuthorizationServerMetadata(h.oauthBaseURL(r)))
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
	grantTypes := []string{"authorization_code", "refresh_token"}
	if authMethod != "none" {
		secret, err = randomOAuthSecret(authn.OAuthClientSecretPrefix)
		if err != nil {
			writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not create client")
			return
		}
		secretHash = authn.HashToken(secret)
		grantTypes = append(grantTypes, "client_credentials")
	}
	if h.store == nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "OAuth store unavailable")
		return
	}
	now := time.Now().UTC()
	client := store.OAuthClientRecord{
		ClientID:     clientID,
		SecretHash:   secretHash,
		AuthMethod:   authMethod,
		RedirectURIs: redirectURIs,
		Name:         strings.TrimSpace(body.ClientName),
		CreatedAt:    now,
		ExpiresAt:    now.Add(oauthClientTTL),
	}
	if err := h.store.PutOAuthClient(r.Context(), client, maxOAuthClients); err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not persist client")
		return
	}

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
	if h.store == nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "OAuth store unavailable")
		return
	}
	client, ok := h.oauthClient(r.Context(), q.Get("client_id"))
	if !ok {
		writeOAuthError(w, http.StatusBadRequest, "invalid_client", "Unknown client_id")
		return
	}
	redirectURI := q.Get("redirect_uri")
	if !slices.Contains(client.RedirectURIs, redirectURI) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_redirect_uri", "redirect_uri is not registered for this client")
		return
	}
	challenge := strings.TrimSpace(q.Get("code_challenge"))
	if !validPKCEChallenge(challenge) || !strings.EqualFold(q.Get("code_challenge_method"), "S256") {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "PKCE with S256 is required")
		return
	}
	resource, ok := h.validateOAuthResource(r, q.Get("resource"))
	if !ok {
		writeOAuthError(w, http.StatusBadRequest, "invalid_target", "resource is required and must match this server or its /mcp endpoint")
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
	entry := store.OAuthConsentRecord{
		TokenHash:   authn.HashToken(consentToken),
		ClientID:    client.ClientID,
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
	if err := h.store.PutOAuthConsent(r.Context(), entry); err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not persist consent request")
		return
	}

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
	if h.store == nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "OAuth store unavailable")
		return
	}
	now := time.Now().UTC()
	entry, err := h.store.ConsumeOAuthConsent(r.Context(), authn.HashToken(consentToken), acc.ID, now)
	if errors.Is(err, store.ErrConsentAccountMismatch) {
		writeOAuthError(w, http.StatusForbidden, "access_denied", "Signed-in account does not match the consent request")
		return
	}
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not load consent request")
		return
	}
	if entry == nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "Consent request is invalid or expired")
		return
	}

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
	codeRec := store.OAuthCodeRecord{
		CodeHash:    authn.HashToken(code),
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
	if err := h.store.PutOAuthCode(r.Context(), codeRec); err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not persist authorization code")
		return
	}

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

func renderOAuthConsentPage(w http.ResponseWriter, consentToken string, entry store.OAuthConsentRecord) {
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

// RFC 7636 §4.1: 43-128 characters from [A-Za-z0-9._~-]; §4.2 S256 challenge is 43 chars.
func validPKCEVerifier(v string) bool {
	if len(v) < 43 || len(v) > 128 {
		return false
	}
	for i := 0; i < len(v); i++ {
		c := v[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '~' || c == '-' {
			continue
		}
		return false
	}
	return true
}

func validPKCEChallenge(ch string) bool {
	if len(ch) != 43 {
		return false
	}
	for i := 0; i < len(ch); i++ {
		c := ch[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			continue
		}
		return false
	}
	return true
}

func (h *Handler) handleOAuthToken(w http.ResponseWriter, r *http.Request) {
	if h.loginLimiter != nil {
		clientIP := httpx.ExtractClientIP(r, h.trustProxy)
		if err := h.loginLimiter.Allow(r.Context(), "oauthtoken:"+clientIP, 60); err != nil {
			writeOAuthError(w, http.StatusTooManyRequests, "temporarily_unavailable", "Too many token requests")
			return
		}
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	if err := r.ParseForm(); err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "Malformed form body")
		return
	}
	grantType := r.Form.Get("grant_type")
	clientID, clientSecret := oauthClientCredentials(r)
	switch grantType {
	case "client_credentials":
		// Only static consumer credentials (bsql_c_*) may authenticate the
		// client_credentials grant. Accepting an OAuth access token (bsql_o_*)
		// would let a narrow, actor-bound, audience-bound token mint a widened,
		// actor-less and audience-less token for all consumer bindings.
		if !authn.IsConsumerToken(clientSecret) {
			writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "client_secret must be a static consumer credential")
			return
		}
		consumer, err := h.execSvc.AuthenticateConsumer(r.Context(), clientSecret)
		if err != nil || clientID == "" || consumer.ID != clientID {
			writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "client_id and client_secret do not identify an active consumer")
			return
		}
		resource, ok := h.validateOAuthResource(r, r.Form.Get("resource"))
		if !ok {
			writeOAuthError(w, http.StatusBadRequest, "invalid_target", "resource is required and must match this server or its /mcp endpoint")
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
		h.issueOAuthResponse(w, consumer.ID, clientID, "", scopes, resource)
	case "authorization_code":
		if h.store == nil {
			writeOAuthError(w, http.StatusInternalServerError, "server_error", "OAuth store unavailable")
			return
		}
		client, ok := h.oauthClient(r.Context(), clientID)
		if !ok {
			writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "Unknown client_id")
			return
		}
		if client.AuthMethod != "none" {
			gotHash := authn.HashToken(clientSecret)
			if clientSecret == "" || client.SecretHash == "" || subtle.ConstantTimeCompare([]byte(gotHash), []byte(client.SecretHash)) != 1 {
				writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "Invalid client credentials")
				return
			}
		}
		code := strings.TrimSpace(r.Form.Get("code"))
		verifier := strings.TrimSpace(r.Form.Get("code_verifier"))
		redirectURI := strings.TrimSpace(r.Form.Get("redirect_uri"))
		codeHash := authn.HashToken(code)
		// Verify binding, PKCE and resource against a non-consuming read first so a
		// mistyped verifier or mismatched resource does not burn the legitimate code.
		entry, err := h.store.GetOAuthCode(r.Context(), codeHash, time.Now().UTC())
		if err != nil {
			writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not load authorization code")
			return
		}
		if entry == nil || entry.ClientID != clientID || entry.RedirectURI != redirectURI {
			writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "Authorization code is invalid or expired")
			return
		}
		sum := sha256.Sum256([]byte(verifier))
		if !validPKCEVerifier(verifier) || subtle.ConstantTimeCompare([]byte(base64.RawURLEncoding.EncodeToString(sum[:])), []byte(entry.Challenge)) != 1 {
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
		if resource == "" {
			writeOAuthError(w, http.StatusBadRequest, "invalid_target", "resource is required (RFC 8707)")
			return
		}
		// Re-read with a conditional DELETE so concurrent redemptions yield one winner.
		entry, err = h.store.ConsumeOAuthCode(r.Context(), codeHash, clientID, redirectURI, time.Now().UTC())
		if err != nil {
			writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not consume authorization code")
			return
		}
		if entry == nil {
			writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "Authorization code is invalid or expired")
			return
		}
		h.issueOAuthTokenResponse(r.Context(), w, entry.ConsumerID, clientID, entry.AccountID, entry.Scopes, resource, true)
	case "refresh_token":
		h.handleOAuthRefreshGrant(w, r, clientID, clientSecret)
	default:
		writeOAuthError(w, http.StatusBadRequest, "unsupported_grant_type", "Supported grants are client_credentials, authorization_code and refresh_token")
	}
}

func (h *Handler) issueOAuthResponse(w http.ResponseWriter, consumerID, clientID, actorID string, scopes []string, audience string) {
	h.issueOAuthTokenResponse(context.Background(), w, consumerID, clientID, actorID, scopes, audience, false)
}

const oauthRefreshTokenTTL = 30 * 24 * time.Hour

func (h *Handler) issueOAuthTokenResponse(ctx context.Context, w http.ResponseWriter, consumerID, clientID, actorID string, scopes []string, audience string, withRefresh bool) {
	resp, err := h.mintOAuthTokenPayload(ctx, consumerID, clientID, actorID, scopes, audience, "", withRefresh)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not issue token")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// mintOAuthTokenPayload mints an access token and optionally persists + returns a
// new hashed-at-rest refresh token in familyID (or a new family when empty).
func (h *Handler) mintOAuthTokenPayload(ctx context.Context, consumerID, clientID, actorID string, scopes []string, audience, familyID string, withRefresh bool) (map[string]any, error) {
	token, expiresIn, err := h.execSvc.IssueOAuthTokenForActor(consumerID, clientID, actorID, scopes, time.Hour, audience)
	if err != nil {
		return nil, err
	}
	resp := map[string]any{
		"access_token": token, "token_type": "Bearer", "expires_in": expiresIn, "scope": strings.Join(scopes, " "),
	}
	if !withRefresh {
		return resp, nil
	}
	rawRefresh, err := randomOAuthSecret(authn.OAuthRefreshTokenPrefix)
	if err != nil {
		return nil, err
	}
	if familyID == "" {
		familyID = ids.New("rtf_", 16)
	}
	now := time.Now().UTC()
	if err := h.store.PutOAuthRefreshToken(ctx, store.OAuthRefreshTokenRecord{
		TokenHash:  authn.HashToken(rawRefresh),
		FamilyID:   familyID,
		ClientID:   clientID,
		ConsumerID: consumerID,
		AccountID:  actorID,
		Resource:   audience,
		Scopes:     scopes,
		CreatedAt:  now,
		ExpiresAt:  now.Add(oauthRefreshTokenTTL),
	}); err != nil {
		return nil, err
	}
	resp["refresh_token"] = rawRefresh
	return resp, nil
}

func (h *Handler) handleOAuthRefreshGrant(w http.ResponseWriter, r *http.Request, clientID, clientSecret string) {
	ctx := r.Context()
	if h.store == nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "OAuth store unavailable")
		return
	}
	client, ok := h.oauthClient(ctx, clientID)
	if !ok || client == nil || clientID == "" {
		writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "Unknown client_id")
		return
	}
	if client.AuthMethod != "none" {
		if clientSecret == "" || client.SecretHash == "" || subtle.ConstantTimeCompare([]byte(authn.HashToken(clientSecret)), []byte(client.SecretHash)) != 1 {
			writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "Invalid client credentials")
			return
		}
	}
	rawRT := strings.TrimSpace(r.Form.Get("refresh_token"))
	if !authn.IsOAuthRefreshToken(rawRT) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "Refresh token is invalid, expired or revoked")
		return
	}
	now := time.Now().UTC()
	tokenHash := authn.HashToken(rawRT)
	rec, err := h.store.GetOAuthRefreshToken(ctx, tokenHash)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not load refresh token")
		return
	}
	// Reuse of an already-rotated token indicates theft/credential leakage:kill the lineage.
	if rec != nil && rec.UsedAt != nil {
		if rerr := h.store.RevokeOAuthRefreshFamily(ctx, rec.FamilyID, now); rerr != nil {
			writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not revoke refresh token family")
			return
		}
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "Refresh token reuse detected; grant revoked")
		return
	}
	if rec == nil || rec.ClientID != clientID || rec.RevokedAt != nil || !rec.ExpiresAt.After(now) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "Refresh token is invalid, expired or revoked")
		return
	}
	// Validate target, consumer, actor and narrowed scopes BEFORE consuming the
	// refresh token so non-burning failures leave it usable by the legitimate client.
	resource := rec.Resource
	if rawRes := strings.TrimSpace(r.Form.Get("resource")); rawRes != "" {
		normRes, valid := h.validateOAuthResource(r, rawRes)
		if !valid || (resource != "" && normRes != resource) {
			writeOAuthError(w, http.StatusBadRequest, "invalid_target", "resource does not match authorized target")
			return
		}
		resource = normRes
	}
	if resource == "" {
		writeOAuthError(w, http.StatusBadRequest, "invalid_target", "resource is required (RFC 8707)")
		return
	}
	cons, err := h.store.GetConsumer(ctx, rec.ConsumerID)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not load consumer")
		return
	}
	if cons == nil || cons.RevokedAt != nil || !strings.EqualFold(cons.Status, store.StatusActive) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "Refresh token consumer is inactive")
		return
	}
	if rec.AccountID != "" {
		acc, aerr := h.store.GetAccount(ctx, rec.AccountID)
		if aerr != nil {
			writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not load account")
			return
		}
		if acc == nil || !acc.IsActive() || (acc.TokensRevokedBefore != nil && !rec.CreatedAt.After(*acc.TokensRevokedBefore)) {
			writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "Refresh token authorization is no longer valid")
			return
		}
	}
	current, err := h.execSvc.ConsumerScopes(ctx, rec.ConsumerID)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not load consumer scopes")
		return
	}
	currentSet := make(map[string]bool, len(current))
	for _, sc := range current {
		currentSet[sc] = true
	}
	base := make([]string, 0, len(rec.Scopes))
	for _, sc := range rec.Scopes {
		if currentSet[sc] {
			base = append(base, sc)
		}
	}
	scopes := base
	if reqScopes := strings.TrimSpace(r.Form.Get("scope")); reqScopes != "" {
		narrowed, ok := narrowScopes(reqScopes, base)
		if !ok {
			writeOAuthError(w, http.StatusBadRequest, "invalid_scope", "Requested scope is not granted")
			return
		}
		scopes = narrowed
	}
	if len(scopes) == 0 {
		writeOAuthError(w, http.StatusBadRequest, "invalid_scope", "Requested scope is not granted")
		return
	}
	consumed, err := h.store.ConsumeOAuthRefreshToken(ctx, tokenHash, clientID, now)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not consume refresh token")
		return
	}
	if consumed == nil {
		// Lost a concurrent rotation race: replay of an in-flight token revokes the family.
		if rec2, gerr := h.store.GetOAuthRefreshToken(ctx, tokenHash); gerr == nil && rec2 != nil && rec2.UsedAt != nil {
			_ = h.store.RevokeOAuthRefreshFamily(ctx, rec.FamilyID, time.Now().UTC())
		}
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "Refresh token is invalid, expired or revoked")
		return
	}
	resp, err := h.mintOAuthTokenPayload(ctx, rec.ConsumerID, clientID, rec.AccountID, scopes, resource, rec.FamilyID, true)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not issue rotated tokens")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, resp)
}

func (h *Handler) handleOAuthRevoke(w http.ResponseWriter, r *http.Request) {
	if h.loginLimiter != nil {
		clientIP := httpx.ExtractClientIP(r, h.trustProxy)
		if err := h.loginLimiter.Allow(r.Context(), "oauthrevoke:"+clientIP, 60); err != nil {
			w.Header().Set("Retry-After", "60")
			writeOAuthError(w, http.StatusTooManyRequests, "temporarily_unavailable", "Too many revocation requests")
			return
		}
	}
	if h.store == nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "OAuth store unavailable")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	if err := r.ParseForm(); err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "Malformed form body")
		return
	}
	clientID, clientSecret := oauthClientCredentials(r)
	if clientID == "" {
		writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "Client authentication is required")
		return
	}
	ctx := r.Context()
	if client, ok := h.oauthClient(ctx, clientID); ok {
		if client.AuthMethod != "none" {
			if clientSecret == "" || client.SecretHash == "" || subtle.ConstantTimeCompare([]byte(authn.HashToken(clientSecret)), []byte(client.SecretHash)) != 1 {
				writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "Invalid client credentials")
				return
			}
		}
	} else if authn.IsConsumerToken(clientSecret) {
		cons, err := h.execSvc.AuthenticateConsumer(ctx, clientSecret)
		if err != nil || cons == nil || cons.ID != clientID {
			writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "Invalid client credentials")
			return
		}
	} else {
		writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "Invalid client credentials")
		return
	}
	rawTok := strings.TrimSpace(r.Form.Get("token"))
	if rawTok == "" {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "token is required")
		return
	}
	now := time.Now().UTC()
	switch {
	case authn.IsOAuthRefreshToken(rawTok):
		rec, err := h.store.GetOAuthRefreshToken(ctx, authn.HashToken(rawTok))
		if err != nil {
			writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not load refresh token")
			return
		}
		if rec != nil && rec.ClientID == clientID {
			if err := h.store.RevokeOAuthRefreshFamily(ctx, rec.FamilyID, now); err != nil {
				writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not revoke refresh token family")
				return
			}
		}
	case authn.IsOAuthToken(rawTok) && len(rawTok) <= 8192:
		grant, verr := h.execSvc.VerifyOAuthToken(rawTok)
		if verr == nil && grant != nil && grant.ClientID == clientID && grant.TokenID != "" {
			if err := h.store.RevokeOAuthAccessToken(ctx, grant.TokenID, time.Unix(grant.ExpiresAt, 0).UTC()); err != nil {
				writeOAuthError(w, http.StatusInternalServerError, "server_error", "Could not revoke access token")
				return
			}
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, map[string]any{})
}

func (h *Handler) oauthClient(ctx context.Context, id string) (*store.OAuthClientRecord, bool) {
	if h.store == nil || id == "" {
		return nil, false
	}
	c, err := h.store.GetOAuthClient(ctx, id, time.Now().UTC())
	if err != nil || c == nil {
		return nil, false
	}
	return c, true
}

func (h *Handler) validateOAuthResource(r *http.Request, raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", false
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
	// Split-plane deployments: clients request tokens for the Data Plane's
	// resource, which lives on a different origin than this authorization server.
	if h.sysInfo != nil {
		if normDP, ok := normalizeOAuthResource(h.sysInfo.DataPlaneURL()); ok && (normRes == normDP || normRes == normDP+"/mcp") {
			return normRes, true
		}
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
	if h.oauthBaseOverride != "" {
		return h.oauthBaseOverride
	}
	return httpx.RequestOrigin(r, h.trustProxy)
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
		// "api:*" is the value advertised in scopes_supported. Like "*", it
		// expands to the consumer's current grants, so a token never carries
		// a wildcard that would outlive a later binding revocation.
		if scope == "*" || scope == "api:*" {
			return allowed, true
		}
		if !allowedSet[scope] {
			return nil, false
		}
	}
	return requested, true
}
