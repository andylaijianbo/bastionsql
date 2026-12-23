package httpcontrol

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/bastionsql/bastionsql/internal/engine"
	"github.com/bastionsql/bastionsql/internal/governance"
	"github.com/bastionsql/bastionsql/internal/governance/policy"
	"github.com/bastionsql/bastionsql/internal/kernel/authn"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	"github.com/bastionsql/bastionsql/internal/store/migrations"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
	"github.com/go-chi/chi/v5"
)

var consentTokenRe = regexp.MustCompile(`name="consent_token"\s+value="([^"]+)"`)

type oauthTestFixture struct {
	handler    *Handler
	router     *chi.Mux
	store      store.Store
	execSvc    *engine.ExecutionService
	sessAlice  *http.Cookie
	sessBob    *http.Cookie
	consumerID string
}

func newOAuthTestFixture(t *testing.T) *oauthTestFixture {
	t.Helper()
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	dsn := fmt.Sprintf("file:oauth_test_%d?mode=memory&cache=shared", time.Now().UnixNano())
	st, err := sqlite.NewStore(ctx, dsn, migrations.FS, kr, []byte("oauth-hmac-test-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	pwHash, err := authn.HashPassword("pw-secret")
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	for _, acc := range []store.AccountRecord{
		{ID: "alice", Name: "Alice", Kind: "human", Roles: []string{rbac.RolePlatformAdmin}, Status: "active", PasswordHash: pwHash},
		{ID: "bob", Name: "Bob", Kind: "human", Roles: []string{rbac.RolePlatformAdmin}, Status: "active", PasswordHash: pwHash},
	} {
		if err := st.UpsertAccount(ctx, acc); err != nil {
			t.Fatalf("UpsertAccount(%s): %v", acc.ID, err)
		}
	}
	now := time.Now().UTC()
	for _, s := range []store.SessionRecord{
		{ID: "sess_alice", AccountID: "alice", CSRFToken: "csrf_alice", ExpiresAt: now.Add(time.Hour)},
		{ID: "sess_bob", AccountID: "bob", CSRFToken: "csrf_bob", ExpiresAt: now.Add(time.Hour)},
	} {
		if err := st.CreateSession(ctx, s); err != nil {
			t.Fatalf("CreateSession(%s): %v", s.ID, err)
		}
	}
	if err := st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "cons_1", Name: "Agent One", Kind: "agent", Status: store.StatusActive}); err != nil {
		t.Fatalf("UpsertConsumer: %v", err)
	}
	if err := st.UpsertBinding(ctx, store.AccessBindingRecord{
		ID: "bind_1", ConsumerID: "cons_1", APIID: "orders", Environment: "prod", RateLimitPerMin: 60, ApprovedBy: "alice",
	}); err != nil {
		t.Fatalf("UpsertBinding: %v", err)
	}

	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	execSvc := engine.NewExecutionService(st, nil, nil, nil, []byte("oauth-token-key-0123456789abcdef"))
	h := NewHandler(st, gov, execSvc, nil, nil)
	r := chi.NewRouter()
	h.Mount(r)
	return &oauthTestFixture{
		handler:    h,
		router:     r,
		store:      st,
		execSvc:    execSvc,
		sessAlice:  &http.Cookie{Name: sessionCookieName, Value: "sess_alice"},
		sessBob:    &http.Cookie{Name: sessionCookieName, Value: "sess_bob"},
		consumerID: "cons_1",
	}
}

func (f *oauthTestFixture) registerClient(t *testing.T, name, redirectURI, authMethod string) (string, string) {
	t.Helper()
	payload := map[string]any{"client_name": name, "redirect_uris": []string{redirectURI}}
	if authMethod != "" {
		payload["token_endpoint_auth_method"] = authMethod
	}
	body, _ := json.Marshal(payload)
	req := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/register", bytes.NewReader(body))
	req.RemoteAddr = "198.51.100.10:12345"
	rec := httptest.NewRecorder()
	f.router.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("register(%s) status=%d body=%s", authMethod, rec.Code, rec.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	id, _ := out["client_id"].(string)
	secret, _ := out["client_secret"].(string)
	return id, secret
}

func pkcePair(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func extractConsentToken(t *testing.T, body string) string {
	t.Helper()
	m := consentTokenRe.FindStringSubmatch(body)
	if len(m) < 2 || m[1] == "" {
		t.Fatalf("consent_token not found in body: %s", body)
	}
	return m[1]
}

func TestOAuthDynamicRegistrationAndMetadata(t *testing.T) {
	h := NewHandler(nil, nil, nil, nil, nil)
	body := []byte(`{"client_name":"Claude","redirect_uris":["https://claude.ai/api/mcp/auth_callback"]}`)
	rec := httptest.NewRecorder()
	h.handleOAuthRegister(rec, httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/register", bytes.NewReader(body)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("register status = %d, body=%s", rec.Code, rec.Body.String())
	}
	var payload map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload["client_id"] == "" || payload["client_secret"] == "" {
		t.Fatalf("registration response missing credentials: %v", payload)
	}
	if payload["token_endpoint_auth_method"] != "client_secret_basic" {
		t.Fatalf("default auth method = %v, want client_secret_basic", payload["token_endpoint_auth_method"])
	}

	// Public client (auth_method: none) must omit client_secret and client_credentials grant.
	pubBody := []byte(`{"client_name":"CLI","redirect_uris":["http://127.0.0.1:8080/cb"],"token_endpoint_auth_method":"none"}`)
	pubRec := httptest.NewRecorder()
	h.handleOAuthRegister(pubRec, httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/register", bytes.NewReader(pubBody)))
	if pubRec.Code != http.StatusCreated {
		t.Fatalf("public register status = %d, body=%s", pubRec.Code, pubRec.Body.String())
	}
	var pubPayload map[string]any
	if err := json.Unmarshal(pubRec.Body.Bytes(), &pubPayload); err != nil {
		t.Fatal(err)
	}
	if pubPayload["token_endpoint_auth_method"] != "none" {
		t.Fatalf("public auth method = %v, want none", pubPayload["token_endpoint_auth_method"])
	}
	if _, hasSecret := pubPayload["client_secret"]; hasSecret {
		t.Fatalf("public client must not receive client_secret: %v", pubPayload)
	}

	// Unsupported auth method rejected.
	badBody := []byte(`{"client_name":"Bad","redirect_uris":["https://claude.ai/cb"],"token_endpoint_auth_method":"private_key_jwt"}`)
	badRec := httptest.NewRecorder()
	h.handleOAuthRegister(badRec, httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/register", bytes.NewReader(badBody)))
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("unsupported auth method status = %d, want 400", badRec.Code)
	}

	meta := httptest.NewRecorder()
	h.handleProtectedResourceMetadata(meta, httptest.NewRequest(http.MethodGet, "http://bastion.example.com/.well-known/oauth-protected-resource", nil))
	if meta.Code != http.StatusOK || meta.Body.String() == "" {
		t.Fatalf("PRM status = %d", meta.Code)
	}
	var prm map[string]any
	_ = json.Unmarshal(meta.Body.Bytes(), &prm)
	if prm["resource"] != "http://bastion.example.com/mcp" {
		t.Fatalf("PRM resource = %v", prm["resource"])
	}
}

func TestOAuthRegisterRateLimitAndCapEviction(t *testing.T) {
	h := NewHandler(nil, nil, nil, nil, nil)
	body := []byte(`{"client_name":"Bot","redirect_uris":["https://claude.ai/cb"],"token_endpoint_auth_method":"none"}`)

	for i := 0; i < oauthRegisterRatePerMin; i++ {
		req := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/register", bytes.NewReader(body))
		req.RemoteAddr = "203.0.113.5:9999"
		rec := httptest.NewRecorder()
		h.handleOAuthRegister(rec, req)
		if rec.Code != http.StatusCreated {
			t.Fatalf("req %d status=%d body=%s", i, rec.Code, rec.Body.String())
		}
	}
	// Next request from same IP is rate-limited.
	limitedReq := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/register", bytes.NewReader(body))
	limitedReq.RemoteAddr = "203.0.113.5:9999"
	limitedRec := httptest.NewRecorder()
	h.handleOAuthRegister(limitedRec, limitedReq)
	if limitedRec.Code != http.StatusTooManyRequests {
		t.Fatalf("rate-limited status=%d, want 429", limitedRec.Code)
	}
	// Different IP still succeeds.
	otherReq := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/register", bytes.NewReader(body))
	otherReq.RemoteAddr = "203.0.113.6:9999"
	otherRec := httptest.NewRecorder()
	h.handleOAuthRegister(otherRec, otherReq)
	if otherRec.Code != http.StatusCreated {
		t.Fatalf("other IP status=%d, want 201", otherRec.Code)
	}

	// Cap eviction removes oldest/expired without wiping active clients.
	now := time.Now().UTC()
	h.oauth.mu.Lock()
	h.oauth.clients = make(map[string]oauthClient)
	h.oauth.clients["expired"] = oauthClient{ID: "expired", RedirectURIs: []string{"https://claude.ai/cb"}, CreatedAt: now.Add(-2 * time.Hour), ExpiresAt: now.Add(-time.Minute)}
	for i := 0; i < maxOAuthClients; i++ {
		id := fmt.Sprintf("c_%04d", i)
		h.oauth.clients[id] = oauthClient{ID: id, RedirectURIs: []string{"https://claude.ai/cb"}, CreatedAt: now.Add(time.Duration(i) * time.Millisecond), ExpiresAt: now.Add(oauthClientTTL)}
	}
	h.oauth.mu.Unlock()

	capReq := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/register", bytes.NewReader(body))
	capReq.RemoteAddr = "203.0.113.7:9999"
	capRec := httptest.NewRecorder()
	h.handleOAuthRegister(capRec, capReq)
	if capRec.Code != http.StatusCreated {
		t.Fatalf("cap register status=%d body=%s", capRec.Code, capRec.Body.String())
	}
	h.oauth.mu.Lock()
	defer h.oauth.mu.Unlock()
	if len(h.oauth.clients) != maxOAuthClients {
		t.Fatalf("clients len=%d, want %d", len(h.oauth.clients), maxOAuthClients)
	}
	if _, ok := h.oauth.clients["expired"]; ok {
		t.Fatal("expected expired client to be evicted")
	}
	if _, ok := h.oauth.clients["c_0000"]; ok {
		t.Fatal("expected oldest active client c_0000 to be evicted")
	}
	if _, ok := h.oauth.clients["c_0511"]; !ok {
		t.Fatal("expected newest active client c_0511 to be preserved")
	}
}

func TestOAuthConsentFlowAndSecurityHeaders(t *testing.T) {
	f := newOAuthTestFixture(t)
	redirectURI := "https://claude.ai/api/mcp/auth_callback"
	clientID, clientSecret := f.registerClient(t, `MCP <script>alert(1)</script>`, redirectURI, "client_secret_basic")
	verifier := "pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz"
	challenge := pkcePair(verifier)

	// 1. GET /oauth/authorize renders HTML consent page instead of redirecting with a code.
	authURL := "http://bastion.example.com/oauth/authorize?" + url.Values{
		"response_type":         {"code"},
		"client_id":             {clientID},
		"redirect_uri":          {redirectURI},
		"code_challenge":        {challenge},
		"code_challenge_method": {"S256"},
		"consumer_id":           {f.consumerID},
		"scope":                 {"api:orders:prod"},
		"state":                 {"st-123"},
		"resource":              {"http://bastion.example.com/mcp/"},
	}.Encode()
	getReq := httptest.NewRequest(http.MethodGet, authURL, nil)
	getReq.AddCookie(f.sessAlice)
	getRec := httptest.NewRecorder()
	f.router.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("GET authorize status=%d loc=%s body=%s", getRec.Code, getRec.Header().Get("Location"), getRec.Body.String())
	}
	if getRec.Header().Get("X-Frame-Options") != "DENY" {
		t.Fatalf("X-Frame-Options = %q, want DENY", getRec.Header().Get("X-Frame-Options"))
	}
	if !strings.Contains(getRec.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
		t.Fatalf("CSP missing frame-ancestors 'none': %q", getRec.Header().Get("Content-Security-Policy"))
	}
	if getRec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", getRec.Header().Get("Cache-Control"))
	}
	body := getRec.Body.String()
	if strings.Contains(body, "<script>alert(1)</script>") {
		t.Fatal("consent page did not escape client name")
	}
	if !strings.Contains(body, "&lt;script&gt;alert(1)&lt;/script&gt;") || !strings.Contains(body, redirectURI) || !strings.Contains(body, f.consumerID) || !strings.Contains(body, "api:orders:prod") {
		t.Fatalf("consent page missing expected fields: %s", body)
	}
	consentToken := extractConsentToken(t, body)

	// 2. Wrong account cannot approve or burn Alice's consent token.
	postDecision := func(cookie *http.Cookie, token, decision string) *httptest.ResponseRecorder {
		form := url.Values{"consent_token": {token}, "decision": {decision}}
		req := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/authorize", strings.NewReader(form.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		f.router.ServeHTTP(rec, req)
		return rec
	}
	if rec := postDecision(f.sessBob, consentToken, "approve"); rec.Code != http.StatusForbidden {
		t.Fatalf("wrong-account POST status=%d, want 403", rec.Code)
	}
	if rec := postDecision(f.sessAlice, "", "approve"); rec.Code != http.StatusBadRequest {
		t.Fatalf("missing consent_token status=%d, want 400", rec.Code)
	}
	if rec := postDecision(f.sessAlice, "nonexistent", "approve"); rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid consent_token status=%d, want 400", rec.Code)
	}

	// 3. Alice approves -> 302 redirect with ?code=...&state=st-123 (no X-Bastion-CSRF header needed).
	approveRec := postDecision(f.sessAlice, consentToken, "approve")
	if approveRec.Code != http.StatusFound {
		t.Fatalf("approve POST status=%d body=%s", approveRec.Code, approveRec.Body.String())
	}
	loc, err := url.Parse(approveRec.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	code := loc.Query().Get("code")
	if code == "" || loc.Query().Get("state") != "st-123" {
		t.Fatalf("unexpected approve redirect: %s", loc.String())
	}

	// 4. Reusing consumed consent token fails.
	if rec := postDecision(f.sessAlice, consentToken, "approve"); rec.Code != http.StatusBadRequest {
		t.Fatalf("reused consent_token status=%d, want 400", rec.Code)
	}

	// 5. Confidential client_secret enforced on authorization_code grant without burning code.
	tokenForm := url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {redirectURI},
		"code_verifier": {verifier},
		"client_id":     {clientID},
	}
	noSecretReq := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/token", strings.NewReader(tokenForm.Encode()))
	noSecretReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	noSecretRec := httptest.NewRecorder()
	f.router.ServeHTTP(noSecretRec, noSecretReq)
	if noSecretRec.Code != http.StatusUnauthorized {
		t.Fatalf("missing client_secret status=%d, want 401", noSecretRec.Code)
	}

	wrongSecretReq := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/token", strings.NewReader(tokenForm.Encode()))
	wrongSecretReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	wrongSecretReq.SetBasicAuth(clientID, "wrong-secret")
	wrongSecretRec := httptest.NewRecorder()
	f.router.ServeHTTP(wrongSecretRec, wrongSecretReq)
	if wrongSecretRec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong client_secret status=%d, want 401", wrongSecretRec.Code)
	}

	// Mismatched resource rejected.
	badResForm := url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {redirectURI},
		"code_verifier": {verifier},
		"resource":      {"http://evil.example.com/mcp"},
	}
	badResReq := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/token", strings.NewReader(badResForm.Encode()))
	badResReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	badResReq.SetBasicAuth(clientID, clientSecret)
	badResRec := httptest.NewRecorder()
	f.router.ServeHTTP(badResRec, badResReq)
	if badResRec.Code != http.StatusBadRequest || !strings.Contains(badResRec.Body.String(), "invalid_target") {
		t.Fatalf("bad resource token status=%d body=%s", badResRec.Code, badResRec.Body.String())
	}

	// Issue a fresh code to test successful exchange with RFC 8707 aud.
	getReq2 := httptest.NewRequest(http.MethodGet, authURL, nil)
	getReq2.AddCookie(f.sessAlice)
	getRec2 := httptest.NewRecorder()
	f.router.ServeHTTP(getRec2, getReq2)
	approveRec2 := postDecision(f.sessAlice, extractConsentToken(t, getRec2.Body.String()), "approve")
	loc2, _ := url.Parse(approveRec2.Header().Get("Location"))
	code2 := loc2.Query().Get("code")

	okForm := url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code2},
		"redirect_uri":  {redirectURI},
		"code_verifier": {verifier},
	}
	okReq := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/token", strings.NewReader(okForm.Encode()))
	okReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	okReq.SetBasicAuth(clientID, clientSecret)
	okRec := httptest.NewRecorder()
	f.router.ServeHTTP(okRec, okReq)
	if okRec.Code != http.StatusOK {
		t.Fatalf("token exchange status=%d body=%s", okRec.Code, okRec.Body.String())
	}
	var tokResp map[string]any
	if err := json.Unmarshal(okRec.Body.Bytes(), &tokResp); err != nil {
		t.Fatal(err)
	}
	rawTok, _ := tokResp["access_token"].(string)
	grant, err := f.execSvc.VerifyOAuthTokenForAudience(rawTok, "http://bastion.example.com/mcp")
	if err != nil {
		t.Fatalf("VerifyOAuthTokenForAudience failed: %v", err)
	}
	if grant.Audience != "http://bastion.example.com/mcp" {
		t.Fatalf("grant.Audience = %q, want http://bastion.example.com/mcp", grant.Audience)
	}

	// 6. Deny decision redirects with error=access_denied&state=...
	getReq3 := httptest.NewRequest(http.MethodGet, authURL, nil)
	getReq3.AddCookie(f.sessAlice)
	getRec3 := httptest.NewRecorder()
	f.router.ServeHTTP(getRec3, getReq3)
	denyRec := postDecision(f.sessAlice, extractConsentToken(t, getRec3.Body.String()), "deny")
	if denyRec.Code != http.StatusFound {
		t.Fatalf("deny POST status=%d body=%s", denyRec.Code, denyRec.Body.String())
	}
	denyLoc, _ := url.Parse(denyRec.Header().Get("Location"))
	if denyLoc.Query().Get("error") != "access_denied" || denyLoc.Query().Get("state") != "st-123" || denyLoc.Query().Get("code") != "" {
		t.Fatalf("unexpected deny redirect: %s", denyLoc.String())
	}
}

func TestOAuthPublicClientAndResourceValidation(t *testing.T) {
	f := newOAuthTestFixture(t)
	redirectURI := "http://127.0.0.1:4567/callback"
	pubID, pubSecret := f.registerClient(t, "Public CLI", redirectURI, "none")
	if pubSecret != "" {
		t.Fatalf("expected empty secret for public client, got %q", pubSecret)
	}

	// Invalid RFC 8707 resource rejected on GET /oauth/authorize.
	badAuthURL := "http://bastion.example.com/oauth/authorize?" + url.Values{
		"response_type":         {"code"},
		"client_id":             {pubID},
		"redirect_uri":          {redirectURI},
		"code_challenge":        {pkcePair("v")},
		"code_challenge_method": {"S256"},
		"consumer_id":           {f.consumerID},
		"resource":              {"http://evil.example.com/mcp"},
	}.Encode()
	badReq := httptest.NewRequest(http.MethodGet, badAuthURL, nil)
	badReq.AddCookie(f.sessAlice)
	badRec := httptest.NewRecorder()
	f.router.ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusBadRequest || !strings.Contains(badRec.Body.String(), "invalid_target") {
		t.Fatalf("invalid resource status=%d body=%s", badRec.Code, badRec.Body.String())
	}

	// Valid public PKCE flow with base resource succeeds without client_secret.
	verifier := "public-pkce-verifier-0123456789"
	goodAuthURL := "http://bastion.example.com/oauth/authorize?" + url.Values{
		"response_type":         {"code"},
		"client_id":             {pubID},
		"redirect_uri":          {redirectURI},
		"code_challenge":        {pkcePair(verifier)},
		"code_challenge_method": {"S256"},
		"consumer_id":           {f.consumerID},
		"resource":              {"http://bastion.example.com/"},
	}.Encode()
	getReq := httptest.NewRequest(http.MethodGet, goodAuthURL, nil)
	getReq.AddCookie(f.sessAlice)
	getRec := httptest.NewRecorder()
	f.router.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("public GET authorize status=%d body=%s", getRec.Code, getRec.Body.String())
	}
	form := url.Values{"consent_token": {extractConsentToken(t, getRec.Body.String())}, "decision": {"approve"}}
	postReq := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/authorize", strings.NewReader(form.Encode()))
	postReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	postReq.AddCookie(f.sessAlice)
	postRec := httptest.NewRecorder()
	f.router.ServeHTTP(postRec, postReq)
	loc, _ := url.Parse(postRec.Header().Get("Location"))
	code := loc.Query().Get("code")

	tokForm := url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {pubID},
		"code":          {code},
		"redirect_uri":  {redirectURI},
		"code_verifier": {verifier},
	}
	tokReq := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/token", strings.NewReader(tokForm.Encode()))
	tokReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	tokRec := httptest.NewRecorder()
	f.router.ServeHTTP(tokRec, tokReq)
	if tokRec.Code != http.StatusOK {
		t.Fatalf("public token exchange status=%d body=%s", tokRec.Code, tokRec.Body.String())
	}
	var tokResp map[string]any
	_ = json.Unmarshal(tokRec.Body.Bytes(), &tokResp)
	grant, err := f.execSvc.VerifyOAuthTokenForAudience(tokResp["access_token"].(string), "http://bastion.example.com")
	if err != nil {
		t.Fatalf("VerifyOAuthTokenForAudience(base): %v", err)
	}
	if grant.Audience != "http://bastion.example.com" {
		t.Fatalf("grant.Audience = %q, want http://bastion.example.com", grant.Audience)
	}
}

func TestOAuthCodesEvictionPreservesActiveEntries(t *testing.T) {
	now := time.Now().UTC()
	codes := make(map[string]oauthCode)
	codes["expired"] = oauthCode{CreatedAt: now.Add(-10 * time.Minute), ExpiresAt: now.Add(-time.Minute)}
	for i := 0; i < maxOAuthCodes; i++ {
		id := fmt.Sprintf("code_%04d", i)
		codes[id] = oauthCode{CreatedAt: now.Add(time.Duration(i) * time.Millisecond), ExpiresAt: now.Add(oauthCodeTTL)}
	}
	evictExpiredAndOldest(
		codes,
		maxOAuthCodes,
		now,
		func(v oauthCode) time.Time { return v.CreatedAt },
		func(v oauthCode) time.Time { return v.ExpiresAt },
	)
	if len(codes) != maxOAuthCodes-1 {
		t.Fatalf("codes len=%d, want %d", len(codes), maxOAuthCodes-1)
	}
	if _, ok := codes["expired"]; ok {
		t.Fatal("expected expired code to be swept")
	}
	if _, ok := codes["code_0000"]; ok {
		t.Fatal("expected oldest active code to be evicted")
	}
	if _, ok := codes[fmt.Sprintf("code_%04d", maxOAuthCodes-1)]; !ok {
		t.Fatal("expected newest active code to be preserved")
	}
}

func TestOAuthScopeNarrowingAndRedirectValidation(t *testing.T) {
	allowed := []string{"api:orders:prod", "api:customers:prod"}
	if scopes, ok := narrowScopes("", allowed); !ok || len(scopes) != 2 {
		t.Fatalf("default scopes = %v ok=%v", scopes, ok)
	}
	if scopes, ok := narrowScopes("api:orders:prod", allowed); !ok || len(scopes) != 1 {
		t.Fatalf("narrowed scopes = %v ok=%v", scopes, ok)
	}
	if _, ok := narrowScopes("api:payments:prod", allowed); ok {
		t.Fatal("expected unknown scope to be rejected")
	}
	for _, raw := range []string{"https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:33418/callback", "http://localhost/cb", "http://[::1]:8080/cb"} {
		if !validOAuthRedirectURI(raw) {
			t.Fatalf("expected redirect URI to be valid: %s", raw)
		}
	}
	for _, raw := range []string{"http://evil.example.com/cb", "https://claude.ai/cb#frag", "javascript:alert(1)"} {
		if validOAuthRedirectURI(raw) {
			t.Fatalf("expected redirect URI to be rejected: %s", raw)
		}
	}
}
