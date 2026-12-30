package httpcontrol

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func postOAuthForm(t *testing.T, f *oauthTestFixture, path string, vals url.Values, basicID, basicSecret string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "http://bastion.example.com"+path, strings.NewReader(vals.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if basicID != "" {
		req.SetBasicAuth(basicID, basicSecret)
	}
	rec := httptest.NewRecorder()
	f.router.ServeHTTP(rec, req)
	return rec
}

func decodeJSONMap(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
		t.Fatalf("unmarshal %d body %q: %v", rec.Code, rec.Body.String(), err)
	}
	return m
}

// exchangeAuthCodeWithRT drives the full authorize+consent+token flow with an
// optional granted scope override, returning (access_token, refresh_token).
func exchangeAuthCodeWithRT(t *testing.T, f *oauthTestFixture, clientID, clientSecret, resource, scope string) (string, string) {
	t.Helper()
	redirectURI := "https://claude.ai/api/mcp/auth_callback"
	verifier := "pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz"
	vals := url.Values{
		"response_type":         {"code"},
		"client_id":             {clientID},
		"redirect_uri":          {redirectURI},
		"code_challenge":        {pkcePair(verifier)},
		"code_challenge_method": {"S256"},
		"consumer_id":           {f.consumerID},
		"resource":              {resource},
	}
	if scope != "" {
		vals.Set("scope", scope)
	}
	getReq := httptest.NewRequest(http.MethodGet, "http://bastion.example.com/oauth/authorize?"+vals.Encode(), nil)
	getReq.AddCookie(f.sessAlice)
	getRec := httptest.NewRecorder()
	f.router.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("authorize status=%d body=%s", getRec.Code, getRec.Body.String())
	}
	consentToken := extractConsentToken(t, getRec.Body.String())

	decForm := url.Values{"consent_token": {consentToken}, "decision": {"approve"}}
	decReq := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/authorize", strings.NewReader(decForm.Encode()))
	decReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	decReq.AddCookie(f.sessAlice)
	decRec := httptest.NewRecorder()
	f.router.ServeHTTP(decRec, decReq)
	if decRec.Code != http.StatusFound {
		t.Fatalf("decision status=%d body=%s", decRec.Code, decRec.Body.String())
	}
	loc, err := url.Parse(decRec.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	code := loc.Query().Get("code")
	if code == "" {
		t.Fatalf("no code in redirect location: %s", loc)
	}
	form := url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {redirectURI},
		"code_verifier": {verifier},
	}
	rec := postOAuthForm(t, f, "/oauth/token", form, clientID, clientSecret)
	if rec.Code != http.StatusOK {
		t.Fatalf("code exchange status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("token response Cache-Control = %q, want no-store", rec.Header().Get("Cache-Control"))
	}
	body := decodeJSONMap(t, rec)
	at, _ := body["access_token"].(string)
	rt, _ := body["refresh_token"].(string)
	if at == "" || !strings.HasPrefix(rt, authn.OAuthRefreshTokenPrefix) {
		t.Fatalf("expected access and bsql_r_ refresh token, got %v", body)
	}
	return at, rt
}

func TestClientCredentialsGrantOmitsRefreshToken(t *testing.T) {
	f := newOAuthTestFixture(t)
	ctx := t.Context()
	cred := authn.NewConsumerToken()
	if err := f.store.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{
		ID: "cc_nort", ConsumerID: f.consumerID, Name: "svc", Prefix: cred.Prefix, SecretHash: cred.Hash,
	}); err != nil {
		t.Fatal(err)
	}
	rec := postOAuthForm(t, f, "/oauth/token", url.Values{
		"grant_type": {"client_credentials"},
		"resource":   {"http://bastion.example.com/mcp"},
	}, f.consumerID, cred.Raw)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	if _, has := decodeJSONMap(t, rec)["refresh_token"]; has {
		t.Fatalf("client_credentials grant must not return refresh_token: %s", rec.Body.String())
	}
}

func TestOAuthRefreshRotationReplayAndScopeNarrowing(t *testing.T) {
	f := newOAuthTestFixture(t)
	ctx := t.Context()
	clientID, clientSecret := f.registerClient(t, "MCP Client", "https://claude.ai/api/mcp/auth_callback", "client_secret_basic")

	// 1. authorization_code exchange issues refresh token bound to actor and resource.
	_, rt1 := exchangeAuthCodeWithRT(t, f, clientID, clientSecret, "http://bastion.example.com/mcp", "api:orders:prod")
	aud := "http://bastion.example.com/mcp"

	// 2. Refresh grant rotates both tokens and the new access token authenticates.
	rec := postOAuthForm(t, f, "/oauth/token", url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {rt1},
	}, clientID, clientSecret)
	if rec.Code != http.StatusOK {
		t.Fatalf("refresh #1 status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("refresh Cache-Control = %q", rec.Header().Get("Cache-Control"))
	}
	b1 := decodeJSONMap(t, rec)
	at2, _ := b1["access_token"].(string)
	rt2, _ := b1["refresh_token"].(string)
	if at2 == "" || rt2 == "" || rt2 == rt1 {
		t.Fatalf("expected rotated access and refresh tokens, got %v", b1)
	}
	if _, _, err := f.execSvc.AuthorizeConsumerForResource(ctx, at2, "", []string{aud}); err != nil {
		t.Fatalf("rotated access token failed to authenticate: %v", err)
	}
	// Re-reading from DB confirms old token is marked used and successor shares family.
	rec1, _ := f.store.GetOAuthRefreshToken(ctx, authn.HashToken(rt1))
	rec2, _ := f.store.GetOAuthRefreshToken(ctx, authn.HashToken(rt2))
	if rec1 == nil || rec1.UsedAt == nil || rec2 == nil || rec2.FamilyID != rec1.FamilyID || rec2.AccountID != "alice" {
		t.Fatalf("unexpected stored lineage: old=%+v new=%+v", rec1, rec2)
	}

	// 3. Replaying rt1 returns invalid_grant AND revokes family, so successor rt2 also fails.
	replay := postOAuthForm(t, f, "/oauth/token", url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {rt1},
	}, clientID, clientSecret)
	if replay.Code != http.StatusBadRequest || decodeJSONMap(t, replay)["error"] != "invalid_grant" {
		t.Fatalf("replay expected 400 invalid_grant, got %d %s", replay.Code, replay.Body.String())
	}
	succ := postOAuthForm(t, f, "/oauth/token", url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {rt2},
	}, clientID, clientSecret)
	if succ.Code != http.StatusBadRequest || decodeJSONMap(t, succ)["error"] != "invalid_grant" {
		t.Fatalf("successor after family revocation expected invalid_grant, got %d %s", succ.Code, succ.Body.String())
	}

	// 4. Narrowed scope works and narrows further on a subsequent rotation.
	_, rta := exchangeAuthCodeWithRT(t, f, clientID, clientSecret, "http://bastion.example.com/mcp", "api:orders:prod")
	n1 := postOAuthForm(t, f, "/oauth/token", url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {rta},
		"scope":         {"api:orders:prod"},
	}, clientID, clientSecret)
	if n1.Code != http.StatusOK {
		t.Fatalf("narrow same scope status=%d body=%s", n1.Code, n1.Body.String())
	}
	rtb := decodeJSONMap(t, n1)["refresh_token"].(string)

	// Requesting ungranted scope returns invalid_scope WITHOUT burning the token.
	badScope := postOAuthForm(t, f, "/oauth/token", url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {rtb},
		"scope":         {"api:ungranted:prod"},
	}, clientID, clientSecret)
	if badScope.Code != http.StatusBadRequest || decodeJSONMap(t, badScope)["error"] != "invalid_scope" {
		t.Fatalf("expected invalid_scope, got %d %s", badScope.Code, badScope.Body.String())
	}
	// Omitted scope preserves base scopes; token was not burned.
	preserve := postOAuthForm(t, f, "/oauth/token", url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {rtb},
	}, clientID, clientSecret)
	if preserve.Code != http.StatusOK || decodeJSONMap(t, preserve)["scope"] != "api:orders:prod" {
		t.Fatalf("omitted scope should preserve base scope without token burn, got %d %s", preserve.Code, preserve.Body.String())
	}
	rtc := decodeJSONMap(t, preserve)["refresh_token"].(string)

	// 5. Resource mismatch returns invalid_target without burning the token.
	badRes := postOAuthForm(t, f, "/oauth/token", url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {rtc},
		"resource":      {"http://bastion.example.com"},
	}, clientID, clientSecret)
	// "http://bastion.example.com" is a valid target for this server but differs from /mcp -> mismatch.
	if badRes.Code != http.StatusBadRequest || decodeJSONMap(t, badRes)["error"] != "invalid_target" {
		t.Fatalf("expected invalid_target on mismatched resource, got %d %s", badRes.Code, badRes.Body.String())
	}
	afterRes := postOAuthForm(t, f, "/oauth/token", url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {rtc},
		"resource":      {"http://bastion.example.com/mcp"},
	}, clientID, clientSecret)
	if afterRes.Code != http.StatusOK {
		t.Fatalf("token should survive invalid_target attempt, got %d %s", afterRes.Code, afterRes.Body.String())
	}
}

func TestOAuthRevokeEndpointAndMetadata(t *testing.T) {
	f := newOAuthTestFixture(t)
	ctx := t.Context()
	aud := "http://bastion.example.com/mcp"

	// Metadata advertises revocation_endpoint and refresh_token grant.
	mRec := httptest.NewRecorder()
	f.router.ServeHTTP(mRec, httptest.NewRequest(http.MethodGet, "http://bastion.example.com/.well-known/oauth-authorization-server", nil))
	if mRec.Code != http.StatusOK {
		t.Fatalf("metadata status=%d", mRec.Code)
	}
	m := decodeJSONMap(t, mRec)
	if m["revocation_endpoint"] != "http://bastion.example.com/oauth/revoke" {
		t.Fatalf("metadata revocation_endpoint = %v", m["revocation_endpoint"])
	}
	if !strings.Contains(mRec.Body.String(), "refresh_token") {
		t.Fatalf("metadata missing refresh_token grant: %s", mRec.Body.String())
	}

	// 1. client_credentials consumer-token client auth: revoking one access token leaves another working.
	cred := authn.NewConsumerToken()
	if err := f.store.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{
		ID: "cc_rev", ConsumerID: f.consumerID, Name: "svc", Prefix: cred.Prefix, SecretHash: cred.Hash,
	}); err != nil {
		t.Fatal(err)
	}
	ccToken := func() string {
		rec := postOAuthForm(t, f, "/oauth/token", url.Values{
			"grant_type": {"client_credentials"}, "resource": {aud},
		}, f.consumerID, cred.Raw)
		if rec.Code != http.StatusOK {
			t.Fatalf("client_credentials status=%d body=%s", rec.Code, rec.Body.String())
		}
		return decodeJSONMap(t, rec)["access_token"].(string)
	}
	atA, atB := ccToken(), ccToken()
	revA := postOAuthForm(t, f, "/oauth/revoke", url.Values{"token": {atA}}, f.consumerID, cred.Raw)
	if revA.Code != http.StatusOK || strings.TrimSpace(revA.Body.String()) != "{}" {
		t.Fatalf("revoke access status=%d body=%q", revA.Code, revA.Body.String())
	}
	if revA.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("revoke Cache-Control = %q", revA.Header().Get("Cache-Control"))
	}
	if _, _, err := f.execSvc.AuthorizeConsumerForResource(ctx, atA, "", []string{aud}); err == nil || !strings.Contains(err.Error(), "OAuth token has been revoked") {
		t.Fatalf("expected revoked access token to be rejected, got %v", err)
	}
	if _, _, err := f.execSvc.AuthorizeConsumerForResource(ctx, atB, "", []string{aud}); err != nil {
		t.Fatalf("sibling access token must remain valid: %v", err)
	}

	// 2. Registered client revokes its own access token and refresh token (family).
	clientID, clientSecret := f.registerClient(t, "Revoker", "https://claude.ai/api/mcp/auth_callback", "client_secret_basic")
	_, rt := exchangeAuthCodeWithRT(t, f, clientID, clientSecret, aud, "api:orders:prod")
	r1 := postOAuthForm(t, f, "/oauth/token", url.Values{"grant_type": {"refresh_token"}, "refresh_token": {rt}}, clientID, clientSecret)
	if r1.Code != http.StatusOK {
		t.Fatalf("refresh before revoke failed: %d %s", r1.Code, r1.Body.String())
	}
	rBody := decodeJSONMap(t, r1)
	atReg, rtReg := rBody["access_token"].(string), rBody["refresh_token"].(string)
	if rec := postOAuthForm(t, f, "/oauth/revoke", url.Values{"token": {atReg}, "token_type_hint": {"access_token"}}, clientID, clientSecret); rec.Code != http.StatusOK {
		t.Fatalf("registered revoke access status=%d body=%s", rec.Code, rec.Body.String())
	}
	if _, _, err := f.execSvc.AuthorizeConsumerForResource(ctx, atReg, "", []string{aud}); err == nil || !strings.Contains(err.Error(), "OAuth token has been revoked") {
		t.Fatalf("registered client access token should be revoked, got %v", err)
	}
	if rec := postOAuthForm(t, f, "/oauth/revoke", url.Values{"token": {rtReg}, "token_type_hint": {"refresh_token"}}, clientID, clientSecret); rec.Code != http.StatusOK {
		t.Fatalf("revoke refresh status=%d", rec.Code)
	}
	if rr := postOAuthForm(t, f, "/oauth/token", url.Values{"grant_type": {"refresh_token"}, "refresh_token": {rtReg}}, clientID, clientSecret); rr.Code != http.StatusBadRequest || decodeJSONMap(t, rr)["error"] != "invalid_grant" {
		t.Fatalf("revoked refresh token must return invalid_grant, got %d %s", rr.Code, rr.Body.String())
	}

	// 3. Cross-client revocation returns 200 but never revokes victim's tokens.
	victimID, _ := f.registerClient(t, "Victim", "https://claude.ai/api/mcp/auth_callback", "none")
	_, victimRT := exchangeAuthCodeWithRT(t, f, victimID, "", "http://bastion.example.com/mcp", "api:orders:prod")
	victimTok, _, err := f.execSvc.IssueOAuthTokenForActor(f.consumerID, victimID, "", []string{"api:orders:prod"}, time.Hour, aud)
	if err != nil {
		t.Fatal(err)
	}
	if rec := postOAuthForm(t, f, "/oauth/revoke", url.Values{"token": {victimRT}}, clientID, clientSecret); rec.Code != http.StatusOK {
		t.Fatalf("cross-client revoke refresh must return 200, got %d", rec.Code)
	}
	if rec := postOAuthForm(t, f, "/oauth/revoke", url.Values{"token": {victimTok}}, clientID, clientSecret); rec.Code != http.StatusOK {
		t.Fatalf("cross-client revoke access must return 200, got %d", rec.Code)
	}
	if vr := postOAuthForm(t, f, "/oauth/token", url.Values{"grant_type": {"refresh_token"}, "refresh_token": {victimRT}}, victimID, ""); vr.Code != http.StatusOK {
		t.Fatalf("victim's refresh token must survive attacker's revoke, got %d %s", vr.Code, vr.Body.String())
	}
	if _, _, err := f.execSvc.AuthorizeConsumerForResource(ctx, victimTok, "", []string{aud}); err != nil {
		t.Fatalf("victim's access token must survive attacker's revoke: %v", err)
	}

	// 4. Error responses: bad client_secret -> 401 invalid_client; missing token -> 400 invalid_request.
	badSecret := postOAuthForm(t, f, "/oauth/revoke", url.Values{"token": {atB}}, clientID, "wrong-secret")
	if badSecret.Code != http.StatusUnauthorized || decodeJSONMap(t, badSecret)["error"] != "invalid_client" {
		t.Fatalf("expected 401 invalid_client, got %d %s", badSecret.Code, badSecret.Body.String())
	}
	missingTok := postOAuthForm(t, f, "/oauth/revoke", url.Values{}, clientID, clientSecret)
	if missingTok.Code != http.StatusBadRequest || decodeJSONMap(t, missingTok)["error"] != "invalid_request" {
		t.Fatalf("expected 400 invalid_request for missing token, got %d %s", missingTok.Code, missingTok.Body.String())
	}
	// Unknown / non-OAuth token returns 200 {}.
	if unk := postOAuthForm(t, f, "/oauth/revoke", url.Values{"token": {authn.NewConsumerToken().Raw}}, f.consumerID, cred.Raw); unk.Code != http.StatusOK {
		t.Fatalf("unknown token revoke must return 200, got %d", unk.Code)
	}
}

func TestOAuthRefreshBlockedByAccountAccessRevocation(t *testing.T) {
	f := newOAuthTestFixture(t)
	ctx := t.Context()
	clientID, clientSecret := f.registerClient(t, "ActorClient", "https://claude.ai/api/mcp/auth_callback", "client_secret_basic")
	_, rt := exchangeAuthCodeWithRT(t, f, clientID, clientSecret, "http://bastion.example.com/mcp", "api:orders:prod")

	// Advance tokens_revoked_before past the refresh token's created_at.
	acc, err := f.store.GetAccount(ctx, "alice")
	if err != nil || acc == nil {
		t.Fatalf("GetAccount: %+v %v", acc, err)
	}
	cutoff := time.Now().UTC().Add(2 * time.Second)
	if err := f.store.RevokeAccountAccess(ctx, "alice", "alice", cutoff); err != nil {
		t.Fatalf("RevokeAccountAccess: %v", err)
	}
	rec := postOAuthForm(t, f, "/oauth/token", url.Values{"grant_type": {"refresh_token"}, "refresh_token": {rt}}, clientID, clientSecret)
	if rec.Code != http.StatusBadRequest || decodeJSONMap(t, rec)["error"] != "invalid_grant" {
		t.Fatalf("expected invalid_grant after account access revocation, got %d %s", rec.Code, rec.Body.String())
	}
}

func TestOAuthRefreshReplayByAnotherClientDoesNotRevokeVictimFamily(t *testing.T) {
	f := newOAuthTestFixture(t)
	ctx := t.Context()
	clientA, secretA := f.registerClient(t, "Client A", "https://claude.ai/api/mcp/auth_callback", "client_secret_basic")
	clientB, secretB := f.registerClient(t, "Client B", "https://claude.ai/api/mcp/auth_callback", "client_secret_basic")
	aud := "http://bastion.example.com/mcp"

	_, victimRT1 := exchangeAuthCodeWithRT(t, f, clientA, secretA, aud, "api:orders:prod")
	rot := postOAuthForm(t, f, "/oauth/token", url.Values{
		"grant_type": {"refresh_token"}, "refresh_token": {victimRT1},
	}, clientA, secretA)
	if rot.Code != http.StatusOK {
		t.Fatalf("victim rotation failed: %d %s", rot.Code, rot.Body.String())
	}
	victimRT2 := decodeJSONMap(t, rot)["refresh_token"].(string)

	// Client B presents victim's already-rotated refresh token with B's own credentials.
	foreign := postOAuthForm(t, f, "/oauth/token", url.Values{
		"grant_type": {"refresh_token"}, "refresh_token": {victimRT1},
	}, clientB, secretB)
	if foreign.Code != http.StatusBadRequest || decodeJSONMap(t, foreign)["error"] != "invalid_grant" {
		t.Fatalf("foreign replay expected 400 invalid_grant, got %d %s", foreign.Code, foreign.Body.String())
	}

	// Victim's successor token must still refresh cleanly.
	succ := postOAuthForm(t, f, "/oauth/token", url.Values{
		"grant_type": {"refresh_token"}, "refresh_token": {victimRT2},
	}, clientA, secretA)
	if succ.Code != http.StatusOK {
		t.Fatalf("victim successor must remain usable after foreign replay attempt, got %d %s", succ.Code, succ.Body.String())
	}
	if _, _, err := f.execSvc.AuthorizeConsumerForResource(ctx, decodeJSONMap(t, succ)["access_token"].(string), "", []string{aud}); err != nil {
		t.Fatalf("victim successor access token failed to authenticate: %v", err)
	}
}
