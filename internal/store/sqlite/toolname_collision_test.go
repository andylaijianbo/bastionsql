package sqlite_test

import (
	"context"
	"testing"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func TestToolNameCollisionBlockedAcrossEnvironmentsAndSelfUpdate(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("hmac-collision-key-0123456789"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()
	if err := st.UpsertAccount(ctx, store.AccountRecord{ID: "alice", Name: "Alice", Kind: store.KindHuman, Roles: []string{"author"}, Status: store.StatusActive}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"foo-bar", "foo_bar", "other-api"} {
		if err := st.UpsertAPI(ctx, store.APIRecord{ID: id, Name: id, OwnerTeam: "data", OwnerID: "alice"}); err != nil {
			t.Fatal(err)
		}
	}
	mkCand := func(id, apiID, env string, base int) store.CandidateRecord {
		return store.CandidateRecord{
			ID: id, APIID: apiID, Environment: env, BaseReleaseNo: base, State: store.CandidateProposed,
			ProposedBy: "alice", DefinitionJSON: []byte(`{"sql":"SELECT 1"}`), DefinitionHash: "h-" + id,
			PolicyHash: "p", RiskJSON: []byte(`{}`), CreatedAt: time.Now().UTC(), UpdatedAt: time.Now().UTC(),
		}
	}
	approve := func(c store.CandidateRecord) store.CandidateRecord {
		if err := st.CreateCandidate(ctx, c, map[string]any{}); err != nil {
			t.Fatal(err)
		}
		if err := st.UpdateCandidateState(ctx, c.ID, store.CandidateApproved, nil); err != nil {
			t.Fatal(err)
		}
		return c
	}

	// First publish foo-bar in prod.
	if err := st.ActivateCandidates(ctx, []store.CandidateRecord{approve(mkCand("c1", "foo-bar", "prod", 0))}, "alice", ""); err != nil {
		t.Fatalf("first publish: %v", err)
	}
	// Same API ID re-versioned must still succeed.
	if err := st.ActivateCandidates(ctx, []store.CandidateRecord{approve(mkCand("c2", "foo-bar", "prod", 1))}, "alice", ""); err != nil {
		t.Fatalf("re-version of same API must not collide with itself: %v", err)
	}
	// foo_bar in prod collides via normalized tool name foo_bar -> blocked.
	err = st.ActivateCandidates(ctx, []store.CandidateRecord{approve(mkCand("c3", "foo_bar", "prod", 0))}, "alice", "")
	if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeCompatibilityBlocked {
		t.Fatalf("expected CodeCompatibilityBlocked for prod collision, got %v", err)
	}
	// foo_bar in dev (different environment) is allowed.
	if err := st.ActivateCandidates(ctx, []store.CandidateRecord{approve(mkCand("c4", "foo_bar", "dev", 0))}, "alice", ""); err != nil {
		t.Fatalf("different environment must not collide: %v", err)
	}

	// Two colliding candidates in the same batch are rejected together (neither published).
	err = st.ActivateCandidates(ctx, []store.CandidateRecord{
		approve(mkCand("c5", "other-api", "prod", 0)),
		approve(mkCand("c6", "other_api", "prod", 0)),
	}, "alice", "batch_x")
	if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeCompatibilityBlocked {
		t.Fatalf("expected batch collision rejected, got %v", err)
	}
}

func TestPruneExpiredCounterWindows(t *testing.T) {
	ctx := context.Background()
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, mustKeyRing(t), []byte("hmac-prune-key-0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	now := time.Unix(1_800_000_000, 0).UTC()
	past := now.Add(-time.Hour)
	future := now.Add(time.Hour)
	db := st.DB()
	for _, tc := range []struct {
		tbl, col string
	}{
		{"rate_limit_windows", "scope_key"},
		{"loop_breaker_hits", "hit_key"},
	} {
		if _, err := db.Exec(`INSERT INTO `+tc.tbl+` (`+tc.col+`, window_start, count, expires_at) VALUES ('expired1', 1, 1, ?), ('active1', 2, 1, ?), ('legacy_null_expiry', 30, 1, NULL)`, past.UTC().Format(store.StorageTimeFmt), future.UTC().Format(store.StorageTimeFmt)); err != nil {
			t.Fatalf("insert %s: %v", tc.tbl, err)
		}
	}

	n, err := st.PruneExpiredCounterWindows(ctx, now)
	if err != nil || n != 2 {
		t.Fatalf("expected 2 expired rows pruned, got %d, err=%v", n, err)
	}
	for _, tc := range []struct {
		tbl string
	}{
		{"rate_limit_windows"},
		{"loop_breaker_hits"},
	} {
		var remaining []string
		col := "scope_key"
		if tc.tbl == "loop_breaker_hits" {
			col = "hit_key"
		}
		r, err := db.Query(`SELECT ` + col + ` FROM ` + tc.tbl + ` ORDER BY ` + col)
		if err != nil {
			t.Fatal(err)
		}
		for r.Next() {
			var v string
			if err := r.Scan(&v); err != nil {
				t.Fatal(err)
			}
			remaining = append(remaining, v)
		}
		_ = r.Close()
		if len(remaining) != 2 || remaining[0] != "active1" || remaining[1] != "legacy_null_expiry" {
			t.Fatalf("%s: expected active1 and NULL-expiry row to remain, got %v", tc.tbl, remaining)
		}
	}
}

func mustKeyRing(t *testing.T) *crypto.KeyRing {
	t.Helper()
	kr, err := crypto.NewKeyRing("k1", []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	return kr
}
