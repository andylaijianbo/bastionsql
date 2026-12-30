package postgres_test

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/postgres"
)

func TestPostgresOAuthRefreshTokensAndRevocation(t *testing.T) {
	pgURL := os.Getenv("BASTION_TEST_PG_URL")
	if pgURL == "" {
		t.Skip("BASTION_TEST_PG_URL not set; skipping real PG 16 integration test")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	kr, err := crypto.NewKeyRing("k1", []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	schema := randomSchema("bastion_rt")
	st, err := postgres.NewStore(ctx, postgres.Options{
		ConnURL:      pgURL,
		Schema:       schema,
		MaxConns:     4,
		MigrationsFS: migrations.FS,
		KeyRing:      kr,
		HMACKey:      []byte("pg-hmac-key-32-bytes-long-000001"),
	})
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() {
		_, _ = st.Pool().Exec(context.Background(), `DROP SCHEMA IF EXISTS "`+schema+`" CASCADE`)
		_ = st.Close()
	}()

	now := time.Now().UTC()
	hashA, hashB, jti := "rt_"+ids.Hex(12), "rt_"+ids.Hex(12), "jti_"+ids.Hex(12)
	for _, tc := range []struct {
		hash string
		fam  string
	}{{hashA, "fam_pg_a"}, {hashB, "fam_pg_a"}} {
		err := st.PutOAuthRefreshToken(ctx, store.OAuthRefreshTokenRecord{
			TokenHash: tc.hash, FamilyID: tc.fam, ClientID: "pg_client", ConsumerID: "pg_cons",
			AccountID: "pg_alice", Resource: "https://bastion.example.com/mcp",
			Scopes: []string{"api:orders:prod"}, CreatedAt: now, ExpiresAt: now.Add(30 * 24 * time.Hour),
		})
		if err != nil {
			t.Fatalf("PutOAuthRefreshToken(%s): %v", tc.hash, err)
		}
	}

	got, err := st.GetOAuthRefreshToken(ctx, hashA)
	if err != nil || got == nil || got.UsedAt != nil || got.RevokedAt != nil || len(got.Scopes) != 1 || got.Scopes[0] != "api:orders:prod" {
		t.Fatalf("GetOAuthRefreshToken roundtrip = (%+v, %v)", got, err)
	}
	// Consume must populate used_at TIMESTAMPTZ from NULL and not remove the row.
	consumed, err := st.ConsumeOAuthRefreshToken(ctx, hashA, "pg_client", now)
	if err != nil || consumed == nil || consumed.UsedAt == nil {
		t.Fatalf("ConsumeOAuthRefreshToken = (%+v, %v), want non-nil with UsedAt", consumed, err)
	}
	after, err := st.GetOAuthRefreshToken(ctx, hashA)
	if err != nil || after == nil || after.UsedAt == nil {
		t.Fatalf("expected persisted used_at after consume, got (%+v, %v)", after, err)
	}
	// Second consume and replay consume both return nil.
	if c2, err := st.ConsumeOAuthRefreshToken(ctx, hashA, "pg_client", now.Add(time.Second)); err != nil || c2 != nil {
		t.Fatalf("re-consume must return nil, got (%+v, %v)", c2, err)
	}
	// Family revocation revokes the unused sibling B as well.
	if err := st.RevokeOAuthRefreshFamily(ctx, "fam_pg_a", now); err != nil {
		t.Fatal(err)
	}
	if recB, err := st.GetOAuthRefreshToken(ctx, hashB); err != nil || recB == nil || recB.RevokedAt == nil {
		t.Fatalf("expected family sibling revoked, got (%+v, %v)", recB, err)
	}

	// Access-token denylist with TIMESTAMPTZ comparison.
	if err := st.RevokeOAuthAccessToken(ctx, jti, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if ok, err := st.IsOAuthAccessTokenRevoked(ctx, jti, now); err != nil || !ok {
		t.Fatalf("IsOAuthAccessTokenRevoked = (%v, %v), want true", ok, err)
	}
	if ok, err := st.IsOAuthAccessTokenRevoked(ctx, jti, now.Add(2*time.Hour)); err != nil || ok {
		t.Fatalf("expected denylist to stop matching after expiry, got (%v, %v)", ok, err)
	}
	if err := st.PurgeExpiredAuthState(ctx, now.Add(2*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if recB, _ := st.GetOAuthRefreshToken(ctx, hashB); recB == nil {
		// Expires in 30 days: still present, since purge removes expires_at <= now only.
		t.Fatal("live refresh token must survive purge")
	}
}
