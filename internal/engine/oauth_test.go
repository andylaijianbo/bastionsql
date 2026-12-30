package engine

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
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

func TestOAuthTokenActorBindingAndRevocation(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("oauth-engine-hmac-0123456789abcd"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	if err := st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "consumer-1", Name: "C1", Kind: "agent", Status: store.StatusActive}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertAccount(ctx, store.AccountRecord{ID: "alice", Name: "Alice", Kind: store.KindHuman, Roles: []string{"author"}, Status: store.StatusActive}); err != nil {
		t.Fatal(err)
	}

	svc := NewExecutionService(st, nil, nil, nil, []byte("oauth-test-key"))
	actorTok, _, err := svc.IssueOAuthTokenForActor("consumer-1", "client-1", "alice", []string{"api:orders:prod"}, time.Hour, "https://bastion.example.com/mcp")
	if err != nil {
		t.Fatalf("IssueOAuthTokenForActor: %v", err)
	}
	clientTok, _, err := svc.IssueOAuthToken("consumer-1", "client-1", []string{"api:orders:prod"}, time.Hour)
	if err != nil {
		t.Fatalf("IssueOAuthToken: %v", err)
	}

	grant, err := svc.VerifyOAuthToken(actorTok)
	if err != nil {
		t.Fatalf("VerifyOAuthToken(actorTok): %v", err)
	}
	if !strings.HasPrefix(grant.TokenID, "tok_") || grant.ActorID != "alice" {
		t.Fatalf("unexpected grant claims: %+v", grant)
	}
	cGrant, err := svc.VerifyOAuthToken(clientTok)
	if err != nil {
		t.Fatalf("VerifyOAuthToken(clientTok): %v", err)
	}
	if !strings.HasPrefix(cGrant.TokenID, "tok_") || cGrant.ActorID != "" {
		t.Fatalf("unexpected client grant claims: %+v", cGrant)
	}

	if _, _, err := svc.AuthenticateConsumerWithScopes(ctx, actorTok); err != nil {
		t.Fatalf("expected active actor token to authenticate, got %v", err)
	}

	// RFC 8707: a token bound to one resource must not be replayable at another.
	here := []string{"https://bastion.example.com", "https://bastion.example.com/mcp"}
	if _, _, err := svc.AuthorizeConsumerForResource(ctx, actorTok, "", here); err != nil {
		t.Fatalf("expected audience-matching token to authorize, got %v", err)
	}
	if _, _, err := svc.AuthorizeConsumerForResource(ctx, actorTok, "", []string{"https://other.example.com/mcp"}); err == nil {
		t.Fatal("expected token bound to another resource to be rejected")
	}
	if _, _, err := svc.AuthorizeConsumerForResource(ctx, clientTok, "", []string{"https://other.example.com/mcp"}); err == nil {
		t.Fatal("2.0: audience-less token must be rejected by resource servers")
	}
	if _, _, err := svc.AuthorizeConsumerForResource(ctx, clientTok, "", []string{"https://bastion.example.com/mcp"}); err == nil {
		t.Fatal("2.0: audience-less token must be rejected even for its issuer origin")
	}
	if err := st.RevokeAccountAccess(ctx, "alice", "admin", time.Now().UTC()); err != nil {
		t.Fatalf("RevokeAccountAccess: %v", err)
	}
	if _, _, err := svc.AuthenticateConsumerWithScopes(ctx, actorTok); err == nil {
		t.Fatal("expected actor-bound token to be rejected after RevokeAccountAccess")
	}
	if _, _, err := svc.AuthenticateConsumerWithScopes(ctx, clientTok); err != nil {
		t.Fatalf("expected client_credentials token to keep working after actor revocation, got %v", err)
	}
}
