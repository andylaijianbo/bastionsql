package httpcontrol

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func TestOAuth2ResourceRequiredAndNoAudiencelessTokens(t *testing.T) {
	f := newOAuthTestFixture(t)
	ctx := t.Context()

	// 1. client_credentials without resource -> 400 invalid_target.
	cred := authn.NewConsumerToken()
	if err := f.store.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{
		ID: "cc_v2", ConsumerID: f.consumerID, Name: "svc", Prefix: cred.Prefix, SecretHash: cred.Hash,
	}); err != nil {
		t.Fatal(err)
	}
	postToken := func(v url.Values) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/token", strings.NewReader(v.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.SetBasicAuth(f.consumerID, cred.Raw)
		rec := httptest.NewRecorder()
		f.router.ServeHTTP(rec, req)
		return rec
	}
	if rec := postToken(url.Values{"grant_type": {"client_credentials"}}); rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "invalid_target") {
		t.Fatalf("missing resource on client_credentials must fail with invalid_target, got %d %s", rec.Code, rec.Body.String())
	}
	rec := postToken(url.Values{"grant_type": {"client_credentials"}, "resource": {"http://bastion.example.com/mcp"}})
	if rec.Code != http.StatusOK {
		t.Fatalf("client_credentials with resource failed: %d %s", rec.Code, rec.Body.String())
	}
	var tokBody map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &tokBody)
	tok, _ := tokBody["access_token"].(string)
	grant, err := f.execSvc.VerifyOAuthTokenForAudience(tok, "http://bastion.example.com/mcp")
	if err != nil || grant.Audience != "http://bastion.example.com/mcp" {
		t.Fatalf("expected audience-bound token, grant=%+v err=%v", grant, err)
	}

	// 2. Audience-less legacy tokens (injected via internal signer) rejected at resource servers
	// by ExecutionService.AuthorizeConsumerForResource with accepted list (tested in engine/oauth_test.go).
}
