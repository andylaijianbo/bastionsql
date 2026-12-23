package engine

import (
	"strings"
	"testing"
	"time"
)

func TestOAuthTokenRoundTripAndScopes(t *testing.T) {
	svc := NewExecutionService(nil, nil, nil, nil, []byte("oauth-test-key"))
	tok, expiresIn, err := svc.IssueOAuthToken("consumer-1", "client-1", []string{"api:orders:prod"}, time.Hour)
	if err != nil || expiresIn != 3600 || !strings.HasPrefix(tok, "bsql_o_") {
		t.Fatalf("IssueOAuthToken = (%q, %d, %v)", tok, expiresIn, err)
	}
	grant, err := svc.VerifyOAuthToken(tok)
	if err != nil || grant.ConsumerID != "consumer-1" || len(grant.Scopes) != 1 {
		t.Fatalf("VerifyOAuthToken = (%+v, %v)", grant, err)
	}
	if _, err := svc.VerifyOAuthToken(tok + "x"); err == nil {
		t.Fatal("expected tampered token to fail")
	}
	if !ScopeAllows(grant.Scopes, "orders", "prod", "read") {
		t.Fatal("expected scope to allow orders in prod")
	}
	if ScopeAllows(grant.Scopes, "orders", "dev", "read") || ScopeAllows(grant.Scopes, "customers", "prod", "read") {
		t.Fatal("scope allowed an unrelated API or environment")
	}
	if !ScopeAllows(nil, "anything", "prod", "write") {
		t.Fatal("empty scope should preserve legacy static-token behavior")
	}
	if ScopeAllows([]string{"none"}, "orders", "prod", "read") {
		t.Fatal("none scope must deny access")
	}
}
