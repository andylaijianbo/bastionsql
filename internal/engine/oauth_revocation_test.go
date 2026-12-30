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

func TestRevokedOAuthAccessTokenRejectedOnlyAfterRevocation(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("oauth-revocation-hmac-key-32bytes"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()
	if err := st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "cons_rev", Name: "C", Kind: "agent", Status: store.StatusActive}); err != nil {
		t.Fatal(err)
	}

	svc := NewExecutionService(st, nil, nil, nil, []byte("oauth-test-signing-key-0123456789"))
	aud := "https://bastion.example.com/mcp"
	tok1, _, err := svc.IssueOAuthTokenForActor("cons_rev", "client_rev", "", []string{"api:orders:prod"}, time.Hour, aud)
	if err != nil {
		t.Fatal(err)
	}
	tok2, _, err := svc.IssueOAuthTokenForActor("cons_rev", "client_rev", "", []string{"api:orders:prod"}, time.Hour, aud)
	if err != nil {
		t.Fatal(err)
	}
	grant1, err := svc.VerifyOAuthToken(tok1)
	if err != nil || grant1.TokenID == "" {
		t.Fatalf("VerifyOAuthToken: %+v err=%v", grant1, err)
	}

	// Both work before revocation; VerifyOAuthToken stays pure even after revocation.
	if _, _, err := svc.AuthorizeConsumerForResource(ctx, tok1, "", []string{aud}); err != nil {
		t.Fatalf("token 1 should work before revocation: %v", err)
	}
	if err := st.RevokeOAuthAccessToken(ctx, grant1.TokenID, time.Now().UTC().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.VerifyOAuthToken(tok1); err != nil {
		t.Fatalf("VerifyOAuthToken must stay pure (signature-only): %v", err)
	}
	if _, _, err := svc.AuthorizeConsumerForResource(ctx, tok1, "", []string{aud}); err == nil || !strings.Contains(err.Error(), "OAuth token has been revoked") {
		t.Fatalf("expected revoked error, got %v", err)
	}
	if _, _, err := svc.AuthorizeConsumerForResource(ctx, tok2, "", []string{aud}); err != nil {
		t.Fatalf("second token of same consumer must keep working: %v", err)
	}
}
