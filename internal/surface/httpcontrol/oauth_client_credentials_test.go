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

func TestOAuthClientCredentialsRejectsOAuthAccessTokenAsSecret(t *testing.T) {
	f := newOAuthTestFixture(t)
	ctx := t.Context()

	// Narrow, actor-bound, audience-bound OAuth token for this consumer.
	oauthTok, _, err := f.execSvc.IssueOAuthTokenForActor(f.consumerID, "web", "alice", []string{"api:orders:prod:read"}, time.Hour, "https://bastion.example.com/mcp")
	if err != nil {
		t.Fatalf("IssueOAuthTokenForActor: %v", err)
	}
	form := url.Values{"grant_type": {"client_credentials"}}
	req := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/token", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.SetBasicAuth(f.consumerID, oauthTok)
	rec := httptest.NewRecorder()
	f.router.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("OAuth access token used as client_secret returned status=%d (want 401), body=%s", rec.Code, rec.Body.String())
	}
	var body map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if body["error"] != "invalid_client" {
		t.Fatalf("expected invalid_client, got %s", rec.Body.String())
	}

	// Positive control: real bsql_c_* static consumer credential still works.
	cred := authn.NewConsumerToken()
	if err := f.store.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{
		ID: "cc_static_ok", ConsumerID: f.consumerID, Name: "svc", Prefix: cred.Prefix, SecretHash: cred.Hash,
	}); err != nil {
		t.Fatalf("CreateConsumerCredential: %v", err)
	}
	posForm := url.Values{"grant_type": {"client_credentials"}, "resource": {"http://bastion.example.com/mcp"}}
	req2 := httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/token", strings.NewReader(posForm.Encode()))
	req2.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req2.SetBasicAuth(f.consumerID, cred.Raw)
	rec2 := httptest.NewRecorder()
	f.router.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("static consumer credential rejected: status=%d body=%s", rec2.Code, rec2.Body.String())
	}
}
