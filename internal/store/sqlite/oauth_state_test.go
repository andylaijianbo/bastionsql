package sqlite_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func TestOAuthClientsCapEvictionAndExpiry(t *testing.T) {
	ctx := context.Background()
	st := newRuntimeStateStore(t)
	now := time.Now().UTC().Truncate(time.Second)

	// Expired client should be swept on insert and hidden on get.
	expired := store.OAuthClientRecord{
		ClientID:     "c_expired",
		SecretHash:   "hash_exp",
		AuthMethod:   "client_secret_basic",
		Name:         "Expired",
		RedirectURIs: []string{"https://example.com/cb"},
		CreatedAt:    now.Add(-2 * time.Hour),
		ExpiresAt:    now.Add(-time.Minute),
	}
	if err := st.PutOAuthClient(ctx, expired, 3); err != nil {
		t.Fatalf("PutOAuthClient(expired): %v", err)
	}
	if got, err := st.GetOAuthClient(ctx, "c_expired", now); err != nil || got != nil {
		t.Fatalf("expected expired client to return nil, got=(%+v, %v)", got, err)
	}

	// Re-insert expired row, then insert 4 clients with cap 3 -> oldest active evicted.
	if err := st.PutOAuthClient(ctx, expired, 10); err != nil {
		t.Fatalf("re-insert expired: %v", err)
	}
	for i := 0; i < 4; i++ {
		rec := store.OAuthClientRecord{
			ClientID:     fmt.Sprintf("c_%d", i),
			SecretHash:   fmt.Sprintf("hash_%d", i),
			AuthMethod:   "none",
			Name:         fmt.Sprintf("Client %d", i),
			RedirectURIs: []string{"http://127.0.0.1:8080/cb"},
			CreatedAt:    now.Add(time.Duration(i) * time.Second),
			ExpiresAt:    now.Add(time.Hour),
		}
		if err := st.PutOAuthClient(ctx, rec, 3); err != nil {
			t.Fatalf("PutOAuthClient(%s): %v", rec.ClientID, err)
		}
	}
	if got, err := st.GetOAuthClient(ctx, "c_expired", now); err != nil || got != nil {
		t.Fatalf("expected expired client swept, got=(%+v, %v)", got, err)
	}
	if got, err := st.GetOAuthClient(ctx, "c_0", now); err != nil || got != nil {
		t.Fatalf("expected oldest active client c_0 evicted, got=(%+v, %v)", got, err)
	}
	for _, id := range []string{"c_1", "c_2", "c_3"} {
		got, err := st.GetOAuthClient(ctx, id, now)
		if err != nil || got == nil {
			t.Fatalf("expected client %s to remain, got=(%+v, %v)", id, got, err)
		}
	}
}

func TestOAuthCodesConsentsAndOIDCStateAtomicity(t *testing.T) {
	ctx := context.Background()
	st := newRuntimeStateStore(t)
	now := time.Now().UTC().Truncate(time.Second)

	// Authorization code: single-use and expiry.
	if err := st.PutOAuthCode(ctx, store.OAuthCodeRecord{
		CodeHash:    "ch_active",
		ClientID:    "cid",
		ConsumerID:  "cons1",
		AccountID:   "alice",
		RedirectURI: "https://example.com/cb",
		Challenge:   "chal",
		Scopes:      []string{"api:orders:prod"},
		Resource:    "https://bastion.example.com/mcp",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}); err != nil {
		t.Fatalf("PutOAuthCode: %v", err)
	}
	if err := st.PutOAuthCode(ctx, store.OAuthCodeRecord{
		CodeHash:    "ch_expired",
		ClientID:    "cid",
		ConsumerID:  "cons1",
		AccountID:   "alice",
		RedirectURI: "https://example.com/cb",
		Challenge:   "chal",
		CreatedAt:   now.Add(-10 * time.Minute),
		ExpiresAt:   now.Add(-time.Minute),
	}); err != nil {
		t.Fatalf("PutOAuthCode(expired): %v", err)
	}
	if got, err := st.ConsumeOAuthCode(ctx, "ch_expired", "cid", "https://example.com/cb", now); err != nil || got != nil {
		t.Fatalf("expected expired code nil, got=(%+v, %v)", got, err)
	}
	// A valid code presented by the wrong client or redirect URI is refused
	// without being burned: the rightful client can still redeem it.
	for _, wrong := range [][2]string{{"other-client", "https://example.com/cb"}, {"cid", "https://evil.example.com/cb"}} {
		if got, err := st.ConsumeOAuthCode(ctx, "ch_active", wrong[0], wrong[1], now); err != nil || got != nil {
			t.Fatalf("ConsumeOAuthCode(client=%q, redirect=%q) = (%+v, %v), want nil", wrong[0], wrong[1], got, err)
		}
	}
	gotCode, err := st.ConsumeOAuthCode(ctx, "ch_active", "cid", "https://example.com/cb", now)
	if err != nil || gotCode == nil || gotCode.AccountID != "alice" || len(gotCode.Scopes) != 1 {
		t.Fatalf("first ConsumeOAuthCode = (%+v, %v)", gotCode, err)
	}
	if second, err := st.ConsumeOAuthCode(ctx, "ch_active", "cid", "https://example.com/cb", now); err != nil || second != nil {
		t.Fatalf("second ConsumeOAuthCode must return nil, got=(%+v, %v)", second, err)
	}

	// Consent: wrong account fails with ErrConsentAccountMismatch WITHOUT burning token.
	if err := st.PutOAuthConsent(ctx, store.OAuthConsentRecord{
		TokenHash:   "th_1",
		AccountID:   "alice",
		ClientID:    "cid",
		ClientName:  "App",
		ConsumerID:  "cons1",
		RedirectURI: "https://example.com/cb",
		Challenge:   "chal",
		Scopes:      []string{"api:orders:prod"},
		State:       "st1",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}); err != nil {
		t.Fatalf("PutOAuthConsent: %v", err)
	}
	if got, err := st.ConsumeOAuthConsent(ctx, "th_1", "bob", now); !errors.Is(err, store.ErrConsentAccountMismatch) || got != nil {
		t.Fatalf("wrong account ConsumeOAuthConsent = (%+v, %v), want ErrConsentAccountMismatch", got, err)
	}
	// Owner can still consume it after wrong-account attempt.
	gotConsent, err := st.ConsumeOAuthConsent(ctx, "th_1", "alice", now)
	if err != nil || gotConsent == nil || gotConsent.State != "st1" {
		t.Fatalf("owner ConsumeOAuthConsent = (%+v, %v)", gotConsent, err)
	}
	// Replay must return nil.
	if replay, err := st.ConsumeOAuthConsent(ctx, "th_1", "alice", now); err != nil || replay != nil {
		t.Fatalf("replayed ConsumeOAuthConsent = (%+v, %v), want nil", replay, err)
	}

	// OIDC state: single-use and expiry.
	if err := st.PutOIDCState(ctx, store.OIDCStateRecord{
		StateHash:   "sh_1",
		Nonce:       "n1",
		Verifier:    "v1",
		RedirectURI: "https://bastion.example.com/auth/oidc/callback",
		CreatedAt:   now,
		ExpiresAt:   now.Add(10 * time.Minute),
	}); err != nil {
		t.Fatalf("PutOIDCState: %v", err)
	}
	gotState, err := st.ConsumeOIDCState(ctx, "sh_1", now)
	if err != nil || gotState == nil || gotState.Nonce != "n1" {
		t.Fatalf("first ConsumeOIDCState = (%+v, %v)", gotState, err)
	}
	if replay, err := st.ConsumeOIDCState(ctx, "sh_1", now); err != nil || replay != nil {
		t.Fatalf("second ConsumeOIDCState = (%+v, %v), want nil", replay, err)
	}

	// PurgeExpiredAuthState removes expired entries and keeps active ones.
	_ = st.PutOAuthClient(ctx, store.OAuthClientRecord{ClientID: "p_exp", AuthMethod: "none", RedirectURIs: []string{"https://example.com/cb"}, CreatedAt: now, ExpiresAt: now.Add(time.Minute)}, 0)
	_ = st.PutOAuthClient(ctx, store.OAuthClientRecord{ClientID: "p_keep", AuthMethod: "none", RedirectURIs: []string{"https://example.com/cb"}, CreatedAt: now, ExpiresAt: now.Add(time.Hour)}, 0)
	_ = st.PutOAuthCode(ctx, store.OAuthCodeRecord{CodeHash: "pc_exp", ClientID: "c", ConsumerID: "cons", AccountID: "a", RedirectURI: "r", Challenge: "ch", CreatedAt: now, ExpiresAt: now.Add(time.Minute)})
	_ = st.PutOAuthConsent(ctx, store.OAuthConsentRecord{TokenHash: "pt_exp", AccountID: "a", ClientID: "c", ConsumerID: "cons", RedirectURI: "r", Challenge: "ch", CreatedAt: now, ExpiresAt: now.Add(time.Minute)})
	_ = st.PutOIDCState(ctx, store.OIDCStateRecord{StateHash: "ps_exp", Nonce: "n", Verifier: "v", RedirectURI: "r", CreatedAt: now, ExpiresAt: now.Add(time.Minute)})

	if err := st.PurgeExpiredAuthState(ctx, now.Add(2*time.Minute)); err != nil {
		t.Fatalf("PurgeExpiredAuthState: %v", err)
	}
	if got, _ := st.GetOAuthClient(ctx, "p_exp", now); got != nil {
		t.Fatal("expected p_exp purged")
	}
	if got, _ := st.GetOAuthClient(ctx, "p_keep", now.Add(2*time.Minute)); got == nil {
		t.Fatal("expected p_keep preserved")
	}
	// At `now` the code has not expired yet, so a nil result proves the row was
	// deleted rather than filtered out by expiry or a client mismatch.
	if got, err := st.ConsumeOAuthCode(ctx, "pc_exp", "c", "r", now); err != nil || got != nil {
		t.Fatalf("expected pc_exp purged, got=(%+v, %v)", got, err)
	}
	if got, _ := st.ConsumeOAuthConsent(ctx, "pt_exp", "a", now); got != nil {
		t.Fatal("expected pt_exp purged")
	}
	if got, _ := st.ConsumeOIDCState(ctx, "ps_exp", now); got != nil {
		t.Fatal("expected ps_exp purged")
	}
}

func TestRevokeAccountAccessAndUpsertPreservation(t *testing.T) {
	ctx := context.Background()
	st := newRuntimeStateStore(t)
	now := time.Now().UTC().Truncate(time.Second)

	if err := st.UpsertAccount(ctx, store.AccountRecord{
		ID: "alice", Name: "Alice", Kind: store.KindHuman, Roles: []string{"author"}, Status: store.StatusActive,
	}); err != nil {
		t.Fatalf("UpsertAccount: %v", err)
	}
	if err := st.CreateSession(ctx, store.SessionRecord{ID: "sess_1", AccountID: "alice", CSRFToken: "c1", ExpiresAt: now.Add(time.Hour)}); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if err := st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "tok_1", AccountID: "alice", Name: "cli", Prefix: "bsql_a_1", TokenHash: "th_alice"}); err != nil {
		t.Fatalf("CreateAuthorToken: %v", err)
	}

	seqBefore := st.MutationSeq()
	revokeAt := now.Add(5 * time.Second)
	if err := st.RevokeAccountAccess(ctx, "alice", "admin", revokeAt); err != nil {
		t.Fatalf("RevokeAccountAccess: %v", err)
	}
	if st.MutationSeq() <= seqBefore {
		t.Fatalf("expected MutationSeq to advance: before=%d after=%d", seqBefore, st.MutationSeq())
	}
	if s, err := st.GetSession(ctx, "sess_1"); err != nil || s != nil {
		t.Fatalf("expected session deleted, got=(%+v, %v)", s, err)
	}
	if a, err := st.AuthenticateAuthorByTokenHash(ctx, "th_alice"); err != nil || a != nil {
		t.Fatalf("expected author token revoked, got=(%+v, %v)", a, err)
	}
	acc, err := st.GetAccount(ctx, "alice")
	if err != nil || acc == nil || acc.TokensRevokedBefore == nil || !acc.TokensRevokedBefore.Equal(revokeAt) {
		t.Fatalf("expected tokens_revoked_before=%v, got=%+v err=%v", revokeAt, acc, err)
	}

	// UpsertAccount with nil TokensRevokedBefore must NOT clear the stored watermark.
	if err := st.UpsertAccount(ctx, store.AccountRecord{
		ID: "alice", Name: "Alice Updated", Kind: store.KindHuman, Roles: []string{"author"}, Status: store.StatusActive,
	}); err != nil {
		t.Fatalf("UpsertAccount update: %v", err)
	}
	acc2, err := st.GetAccount(ctx, "alice")
	if err != nil || acc2 == nil || acc2.TokensRevokedBefore == nil || !acc2.TokensRevokedBefore.Equal(revokeAt) {
		t.Fatalf("UpsertAccount must preserve tokens_revoked_before=%v, got=%+v err=%v", revokeAt, acc2, err)
	}

	events, err := st.ListResourceAudit(ctx, "account", "alice", "account.access_revoked", 5)
	if err != nil || len(events) != 1 {
		t.Fatalf("expected 1 account.access_revoked audit event, got len=%d err=%v", len(events), err)
	}
	if err := st.RevokeAccountAccess(ctx, "missing", "admin", revokeAt); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("expected ErrNotFound for unknown account, got %v", err)
	}
}

// TestOAuthCodeConcurrentRedemptionSucceedsOnce redeems one valid code from
// many goroutines at once: exactly one gets the grant, the rest get nil.
func TestOAuthCodeConcurrentRedemptionSucceedsOnce(t *testing.T) {
	ctx := context.Background()
	st := newRuntimeStateStore(t)
	now := time.Now().UTC().Truncate(time.Second)
	if err := st.PutOAuthCode(ctx, store.OAuthCodeRecord{
		CodeHash: "ch_race", ClientID: "cid", ConsumerID: "cons1", AccountID: "alice", RedirectURI: "https://example.com/cb",
		Challenge: "chal", CreatedAt: now, ExpiresAt: now.Add(5 * time.Minute),
	}); err != nil {
		t.Fatalf("PutOAuthCode: %v", err)
	}

	const workers = 16
	var wg sync.WaitGroup
	var winners atomic.Int32
	start := make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			got, err := st.ConsumeOAuthCode(ctx, "ch_race", "cid", "https://example.com/cb", now)
			if err != nil {
				t.Errorf("ConsumeOAuthCode: %v", err)
				return
			}
			if got != nil {
				winners.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	if n := winners.Load(); n != 1 {
		t.Fatalf("code redeemed %d times, want exactly once", n)
	}
}
