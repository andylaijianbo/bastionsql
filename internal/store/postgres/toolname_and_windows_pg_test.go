package postgres_test

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/ratelimit"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/postgres"
)

func TestPostgresCounterWindowsExpiryAndToolNameCollision(t *testing.T) {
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
	st, err := postgres.NewStore(ctx, postgres.Options{
		ConnURL:      pgURL,
		Schema:       randomSchema("bastion_w1"),
		MaxConns:     4,
		MigrationsFS: migrations.FS,
		KeyRing:      kr,
		HMACKey:      []byte("pg-hmac-key-32-bytes-long-000001"),
	})
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer st.Close()

	// 1. Rate limiter PG upsert populates expires_at and window counter works.
	lim := ratelimit.NewLimiter(st.Pool())
	if _, err := lim.AllowWithWindows(ctx, "pg_scope_test", 2, 10, 20); err != nil {
		t.Fatalf("AllowWithWindows #1: %v", err)
	}
	if _, err := lim.AllowWithWindows(ctx, "pg_scope_test", 2, 10, 20); err != nil {
		t.Fatalf("AllowWithWindows #2: %v", err)
	}
	if _, err := lim.AllowWithWindows(ctx, "pg_scope_test", 2, 10, 20); err == nil {
		t.Fatal("expected 3rd call to exceed per-minute limit of 2")
	}
	var nullExpiryCount int
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM rate_limit_windows WHERE expires_at IS NULL`).Scan(&nullExpiryCount); err != nil || nullExpiryCount != 0 {
		t.Fatalf("expected all PG rate limit rows to carry expires_at, null=%d err=%v", nullExpiryCount, err)
	}

	// 2. Loop breaker PG upsert populates expires_at and triggers after threshold.
	lb := guardrails.NewLoopBreaker(st.Pool(), 30*time.Second, 2)
	var sawLoop bool
	for i := 0; i < 4; i++ {
		err := lb.Check(ctx, "cons1", "sess1", "api1", "hash1")
		if err != nil {
			if be, ok := berr.AsBastionError(err); ok && be.Code == berr.CodeLoopDetected {
				sawLoop = true
			} else {
				t.Fatalf("unexpected loop breaker error: %v", err)
			}
		}
	}
	if !sawLoop {
		t.Fatal("expected loop breaker to trigger after 2 allowed calls")
	}

	// 3. PruneExpiredCounterWindows deletes expired rows only.
	if _, err := st.DB().ExecContext(ctx, `UPDATE rate_limit_windows SET expires_at = NOW() - INTERVAL '1 hour' WHERE scope_key LIKE '%:day'`); err != nil {
		t.Fatalf("backdate expires_at: %v", err)
	}
	before, err := st.PruneExpiredCounterWindows(ctx, time.Now().UTC())
	if err != nil || before == 0 {
		t.Fatalf("expected pruned count > 0 on PG, got %d err=%v", before, err)
	}
	var remaining int
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM rate_limit_windows`).Scan(&remaining); err != nil || remaining == 0 {
		t.Fatalf("expected unexpired rate limit rows to remain, got %d err=%v", remaining, err)
	}

	// 4. ActivateCandidates collision check and advisory lock on real PG.
	if err := st.UpsertAccount(ctx, store.AccountRecord{ID: "alice", Name: "Alice", Kind: store.KindHuman, Roles: []string{"author"}, Status: store.StatusActive}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"pg-orders", "pg_orders"} {
		if err := st.UpsertAPI(ctx, store.APIRecord{ID: id, Name: id, OwnerTeam: "data", OwnerID: "alice"}); err != nil {
			t.Fatal(err)
		}
	}
	mk := func(cid, apiID string, base int) store.CandidateRecord {
		return store.CandidateRecord{
			ID: cid, APIID: apiID, Environment: "prod", BaseReleaseNo: base, State: store.CandidateProposed,
			ProposedBy: "alice", DefinitionJSON: []byte(`{"sql":"SELECT 1"}`), DefinitionHash: "h-" + cid,
			PolicyHash: "p", RiskJSON: []byte(`{}`), CreatedAt: time.Now().UTC(), UpdatedAt: time.Now().UTC(),
		}
	}
	activate := func(c store.CandidateRecord) error {
		if err := st.CreateCandidate(ctx, c, map[string]any{}); err != nil {
			return err
		}
		if err := st.UpdateCandidateState(ctx, c.ID, store.CandidateApproved, nil); err != nil {
			return err
		}
		return st.ActivateCandidates(ctx, []store.CandidateRecord{c}, "alice", "")
	}
	if err := activate(mk("pg_c1", "pg-orders", 0)); err != nil {
		t.Fatalf("activate first API: %v", err)
	}
	err = activate(mk("pg_c2", "pg_orders", 0))
	if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeCompatibilityBlocked {
		t.Fatalf("expected PG collision BASTION_COMPATIBILITY_BLOCKED, got %v", err)
	}
}
