package sqlite_test

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func TestOAuthRefreshTokenRoundTripAndConcurrentConsume(t *testing.T) {
	ctx := context.Background()
	st := newRuntimeStateStore(t)
	now := time.Now().UTC().Truncate(time.Nanosecond)

	// Validation errors on missing required fields.
	if err := st.PutOAuthRefreshToken(ctx, store.OAuthRefreshTokenRecord{FamilyID: "f", ClientID: "c", ConsumerID: "u", ExpiresAt: now.Add(time.Hour)}); err == nil {
		t.Fatal("expected validation error for empty TokenHash")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeValidationFailed {
		t.Fatalf("expected CodeValidationFailed, got %v", err)
	}

	rec := store.OAuthRefreshTokenRecord{
		TokenHash:  "hash_rt_1",
		FamilyID:   "fam_1",
		ClientID:   "client_1",
		ConsumerID: "cons_1",
		AccountID:  "alice",
		Resource:   "http://bastion.example.com/mcp",
		Scopes:     []string{"api:orders:prod", "api:orders:stage"},
		ExpiresAt:  now.Add(2 * time.Hour),
	}
	if err := st.PutOAuthRefreshToken(ctx, rec); err != nil {
		t.Fatalf("PutOAuthRefreshToken: %v", err)
	}
	got, err := st.GetOAuthRefreshToken(ctx, "hash_rt_1")
	if err != nil || got == nil {
		t.Fatalf("GetOAuthRefreshToken = (%v, %v)", got, err)
	}
	if got.FamilyID != "fam_1" || got.ClientID != "client_1" || got.ConsumerID != "cons_1" || got.AccountID != "alice" || got.Resource != rec.Resource {
		t.Fatalf("unexpected roundtrip fields: %+v", got)
	}
	if got.UsedAt != nil || got.RevokedAt != nil {
		t.Fatalf("new token must not have UsedAt/RevokedAt: %+v", got)
	}
	if got.CreatedAt.IsZero() || !got.ExpiresAt.Equal(rec.ExpiresAt) {
		t.Fatalf("timestamps truncated or missing: created=%v wantExp=%v gotExp=%v", got.CreatedAt, rec.ExpiresAt, got.ExpiresAt)
	}
	if len(got.Scopes) != 2 || got.Scopes[0] != "api:orders:prod" {
		t.Fatalf("scopes mismatch: %v", got.Scopes)
	}
	if missing, err := st.GetOAuthRefreshToken(ctx, "nonexistent"); err != nil || missing != nil {
		t.Fatalf("expected (nil, nil) for missing hash, got (%v, %v)", missing, err)
	}

	// Wrong client must never consume the token.
	if wrong, err := st.ConsumeOAuthRefreshToken(ctx, "hash_rt_1", "other_client", now); err != nil || wrong != nil {
		t.Fatalf("wrong client consume = (%v, %v), want (nil, nil)", wrong, err)
	}

	// 20 concurrent consumers -> exactly one wins and keeps the row with used_at set.
	var wins atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			c, err := st.ConsumeOAuthRefreshToken(ctx, "hash_rt_1", "client_1", time.Now().UTC())
			if err == nil && c != nil {
				if c.FamilyID != "fam_1" || c.Resource != rec.Resource || len(c.Scopes) != 2 || c.UsedAt == nil {
					t.Errorf("winner got unexpected record: %+v", c)
				}
				wins.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	if got := wins.Load(); got != 1 {
		t.Fatalf("expected exactly 1 winner, got %d", got)
	}
	still, err := st.GetOAuthRefreshToken(ctx, "hash_rt_1")
	if err != nil || still == nil || still.UsedAt == nil {
		t.Fatalf("consumed row must remain with UsedAt set: rec=%+v err=%v", still, err)
	}

	// RevokeOAuthRefreshFamily revokes all members of the family (used and unused).
	for _, h := range []string{"hash_rt_2", "hash_rt_3"} {
		if err := st.PutOAuthRefreshToken(ctx, store.OAuthRefreshTokenRecord{
			TokenHash: h, FamilyID: "fam_revoke", ClientID: "client_1", ConsumerID: "cons_1", ExpiresAt: time.Now().UTC().Add(time.Hour),
		}); err != nil {
			t.Fatal(err)
		}
	}
	otherFam := store.OAuthRefreshTokenRecord{
		TokenHash: "hash_other_fam", FamilyID: "fam_other", ClientID: "client_1", ConsumerID: "cons_1", ExpiresAt: time.Now().UTC().Add(time.Hour),
	}
	if err := st.PutOAuthRefreshToken(ctx, otherFam); err != nil {
		t.Fatal(err)
	}
	if err := st.RevokeOAuthRefreshFamily(ctx, "fam_revoke", time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	for _, h := range []string{"hash_rt_2", "hash_rt_3"} {
		r, err := st.GetOAuthRefreshToken(ctx, h)
		if err != nil || r == nil || r.RevokedAt == nil {
			t.Fatalf("expected %s revoked, rec=%+v err=%v", h, r, err)
		}
		if c, err := st.ConsumeOAuthRefreshToken(ctx, h, "client_1", time.Now().UTC()); err != nil || c != nil {
			t.Fatalf("revoked token %s must not be consumable", h)
		}
	}
	if untouched, _ := st.GetOAuthRefreshToken(ctx, "hash_other_fam"); untouched == nil || untouched.RevokedAt != nil {
		t.Fatalf("unrelated family must not be revoked: %+v", untouched)
	}

	// Expired tokens cannot be consumed.
	expired := store.OAuthRefreshTokenRecord{
		TokenHash: "hash_expired", FamilyID: "fam_exp", ClientID: "client_1", ConsumerID: "cons_1", ExpiresAt: now.Add(time.Millisecond),
	}
	if err := st.PutOAuthRefreshToken(ctx, expired); err != nil {
		t.Fatal(err)
	}
	if c, err := st.ConsumeOAuthRefreshToken(ctx, "hash_expired", "client_1", now.Add(time.Second)); err != nil || c != nil {
		t.Fatalf("expired refresh token must not be consumable: rec=%v err=%v", c, err)
	}
}

func TestRevokedOAuthAccessTokensAndPurge(t *testing.T) {
	ctx := context.Background()
	st := newRuntimeStateStore(t)
	now := time.Now().UTC().Truncate(time.Second)

	if err := st.RevokeOAuthAccessToken(ctx, "", now.Add(time.Hour)); err == nil {
		t.Fatal("expected validation error for empty tokenID")
	}
	if err := st.RevokeOAuthAccessToken(ctx, "jti_live", now.Add(time.Hour)); err != nil {
		t.Fatalf("RevokeOAuthAccessToken: %v", err)
	}
	if err := st.RevokeOAuthAccessToken(ctx, "jti_exp", now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	// Duplicate revocation is idempotent.
	if err := st.RevokeOAuthAccessToken(ctx, "jti_live", now.Add(time.Hour)); err != nil {
		t.Fatalf("duplicate RevokeOAuthAccessToken: %v", err)
	}
	if ok, err := st.IsOAuthAccessTokenRevoked(ctx, "jti_live", now); err != nil || !ok {
		t.Fatalf("expected jti_live revoked, got (%v, %v)", ok, err)
	}
	if ok, err := st.IsOAuthAccessTokenRevoked(ctx, "jti_exp", now.Add(2*time.Minute)); err != nil || ok {
		t.Fatalf("expected expired denylist entry ignored, got (%v, %v)", ok, err)
	}
	if ok, err := st.IsOAuthAccessTokenRevoked(ctx, "jti_unknown", now); err != nil || ok {
		t.Fatalf("expected unknown jti not revoked, got (%v, %v)", ok, err)
	}

	// Seed expired + live rows in both tables to test PurgeExpiredAuthState.
	for i, exp := range []time.Duration{-time.Minute, time.Hour} {
		if err := st.PutOAuthRefreshToken(ctx, store.OAuthRefreshTokenRecord{
			TokenHash: fmt.Sprintf("purge_rt_%d", i), FamilyID: fmt.Sprintf("purge_fam_%d", i),
			ClientID: "c", ConsumerID: "u", ExpiresAt: now.Add(exp),
		}); err != nil {
			t.Fatal(err)
		}
		if err := st.RevokeOAuthAccessToken(ctx, fmt.Sprintf("purge_jti_%d", i), now.Add(exp)); err != nil {
			t.Fatal(err)
		}
	}
	if err := st.PurgeExpiredAuthState(ctx, now); err != nil {
		t.Fatalf("PurgeExpiredAuthState: %v", err)
	}
	if r, err := st.GetOAuthRefreshToken(ctx, "purge_rt_0"); err != nil || r != nil {
		t.Fatalf("expired refresh token should be purged: %+v err=%v", r, err)
	}
	if r, err := st.GetOAuthRefreshToken(ctx, "purge_rt_1"); err != nil || r == nil {
		t.Fatalf("live refresh token should survive purge: %+v err=%v", r, err)
	}
	if ok, err := st.IsOAuthAccessTokenRevoked(ctx, "purge_jti_0", now); err != nil || ok {
		t.Fatalf("expired denylist row should be purged: ok=%v err=%v", ok, err)
	}
	if ok, err := st.IsOAuthAccessTokenRevoked(ctx, "purge_jti_1", now); err != nil || !ok {
		t.Fatalf("live denylist row should survive purge: ok=%v err=%v", ok, err)
	}
}
