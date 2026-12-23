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

func TestOAuthTokenAudienceVerification(t *testing.T) {
	svc := NewExecutionService(nil, nil, nil, nil, []byte("oauth-test-key"))

	tok, expiresIn, err := svc.IssueOAuthTokenWithAudience("consumer-1", "client-1", []string{"api:orders:prod"}, time.Hour, "https://bastion.example.com/mcp/")
	if err != nil || expiresIn != 3600 {
		t.Fatalf("IssueOAuthTokenWithAudience = (%q, %d, %v)", tok, expiresIn, err)
	}
	grant, err := svc.VerifyOAuthToken(tok)
	if err != nil {
		t.Fatalf("VerifyOAuthToken: %v", err)
	}
	if grant.Audience != "https://bastion.example.com/mcp" {
		t.Fatalf("grant.Audience = %q, want normalized URL without trailing slash", grant.Audience)
	}
	if _, err := svc.VerifyOAuthTokenForAudience(tok, "https://bastion.example.com/mcp"); err != nil {
		t.Fatalf("VerifyOAuthTokenForAudience exact match failed: %v", err)
	}
	if _, err := svc.VerifyOAuthTokenForAudience(tok, "https://bastion.example.com/mcp/"); err != nil {
		t.Fatalf("VerifyOAuthTokenForAudience trailing slash match failed: %v", err)
	}
	if _, err := svc.VerifyOAuthTokenForAudience(tok, "https://other.example.com/mcp"); err == nil {
		t.Fatal("expected mismatched audience to fail verification")
	}

	// Token without aud fails when caller requires an audience, but still passes VerifyOAuthToken.
	noAudTok, _, err := svc.IssueOAuthToken("consumer-1", "client-1", []string{"api:orders:prod"}, time.Hour)
	if err != nil {
		t.Fatalf("IssueOAuthToken: %v", err)
	}
	if _, err := svc.VerifyOAuthToken(noAudTok); err != nil {
		t.Fatalf("VerifyOAuthToken without audience failed: %v", err)
	}
	if _, err := svc.VerifyOAuthTokenForAudience(noAudTok, "https://bastion.example.com/mcp"); err == nil {
		t.Fatal("expected missing audience to fail when expectedAud is set")
	}
}
