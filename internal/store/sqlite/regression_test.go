package sqlite_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func TestStorePerfAndSCIMRegressions(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("hmac-test-key-0123456789abcdef"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	if err := st.UpsertAccount(ctx, store.AccountRecord{ID: "alice", Name: "Alice Smith", Kind: store.KindHuman, Roles: []string{"viewer"}, Status: store.StatusActive}); err != nil {
		t.Fatalf("upsert alice: %v", err)
	}
	if err := st.UpsertAccount(ctx, store.AccountRecord{ID: "bob", Name: "Bob Jones", Kind: store.KindHuman, Roles: []string{"viewer"}, Status: store.StatusActive}); err != nil {
		t.Fatalf("upsert bob: %v", err)
	}
	// GetAccountByNameFold
	acc, err := st.GetAccountByNameFold(ctx, "alice smith")
	if err != nil || acc == nil || acc.ID != "alice" {
		t.Fatalf("GetAccountByNameFold(name) = %+v, %v", acc, err)
	}
	acc, err = st.GetAccountByNameFold(ctx, "BOB")
	if err != nil || acc == nil || acc.ID != "bob" {
		t.Fatalf("GetAccountByNameFold(id) = %+v, %v", acc, err)
	}

	// SCIM groups: batch refs + case-insensitive displayName lookup
	if err := st.UpsertSCIMGroup(ctx, store.SCIMGroupRecord{ID: "grp_1", DisplayName: "Data Team", Members: []string{"alice"}}); err != nil {
		t.Fatalf("upsert grp_1: %v", err)
	}
	if err := st.UpsertSCIMGroup(ctx, store.SCIMGroupRecord{ID: "grp_2", DisplayName: "Security", Members: []string{"bob"}}); err != nil {
		t.Fatalf("upsert grp_2: %v", err)
	}
	g, err := st.GetSCIMGroupByDisplayName(ctx, "data team")
	if err != nil || g == nil || g.ID != "grp_1" {
		t.Fatalf("GetSCIMGroupByDisplayName = %+v, %v", g, err)
	}
	refs, err := st.ListAccountSCIMGroupRefs(ctx, []string{"alice"})
	if err != nil || len(refs["alice"]) != 1 || refs["alice"][0].ID != "grp_1" || len(refs["bob"]) != 0 {
		t.Fatalf("ListAccountSCIMGroupRefs = %+v, %v", refs, err)
	}

	// PurgeExpiredAuthState removes expired sessions while preserving live ones
	now := time.Now().UTC()
	if err := st.CreateSession(ctx, store.SessionRecord{ID: "sess_old", AccountID: "alice", CSRFToken: "c1", ExpiresAt: now.Add(-time.Hour)}); err != nil {
		t.Fatalf("create expired session: %v", err)
	}
	if err := st.CreateSession(ctx, store.SessionRecord{ID: "sess_live", AccountID: "alice", CSRFToken: "c2", ExpiresAt: now.Add(time.Hour)}); err != nil {
		t.Fatalf("create live session: %v", err)
	}
	if err := st.PurgeExpiredAuthState(ctx, now); err != nil {
		t.Fatalf("PurgeExpiredAuthState: %v", err)
	}
	var oldCnt, liveCnt int
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions WHERE id='sess_old'`).Scan(&oldCnt); err != nil || oldCnt != 0 {
		t.Fatalf("expected expired session purged, count=%d err=%v", oldCnt, err)
	}
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions WHERE id='sess_live'`).Scan(&liveCnt); err != nil || liveCnt != 1 {
		t.Fatalf("expected live session preserved, count=%d err=%v", liveCnt, err)
	}

	// PruneWebhookOutbox removes old delivered/failed rows only
	oldAt := now.Add(-10 * 24 * time.Hour)
	if err := st.EnqueueWebhookOutbox(ctx, store.WebhookOutboxRecord{ID: "ob_done", EventType: "api.updated", PayloadJSON: `{}`, NextAttemptAt: oldAt}); err != nil {
		t.Fatalf("enqueue ob_done: %v", err)
	}
	if _, err := st.DB().ExecContext(ctx, `UPDATE webhook_outbox SET status='delivered', updated_at=? WHERE id='ob_done'`, oldAt.Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("mark delivered: %v", err)
	}
	if err := st.EnqueueWebhookOutbox(ctx, store.WebhookOutboxRecord{ID: "ob_pending", EventType: "api.updated", PayloadJSON: `{}`, NextAttemptAt: oldAt}); err != nil {
		t.Fatalf("enqueue ob_pending: %v", err)
	}
	pruned, err := st.PruneWebhookOutbox(ctx, now.Add(-7*24*time.Hour))
	if err != nil || pruned != 1 {
		t.Fatalf("expected 1 outbox row pruned, got %d err=%v", pruned, err)
	}
}

func TestAuditTxBatchCursorAndLateLockChainParity(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("hmac-batch-key-0123456789abcdef"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	if err := st.UpsertAccount(ctx, store.AccountRecord{ID: "alice", Name: "Alice", Kind: store.KindHuman, Roles: []string{"author", "reviewer"}, Status: store.StatusActive}); err != nil {
		t.Fatalf("upsert alice: %v", err)
	}
	for _, id := range []string{"api_1", "api_2"} {
		if err := st.UpsertAPI(ctx, store.APIRecord{ID: id, Name: id, OwnerTeam: "data", OwnerID: "alice"}); err != nil {
			t.Fatalf("upsert %s: %v", id, err)
		}
	}
	c1 := store.CandidateRecord{
		ID: "cand_1", APIID: "api_1", Environment: "prod", BaseReleaseNo: 0, State: store.CandidateProposed,
		ProposedBy: "alice", DefinitionJSON: json.RawMessage(`{"sql":"SELECT 1"}`), DefinitionHash: "sha256:1",
		PolicyHash: "sha256:p1", RiskJSON: json.RawMessage(`{}`),
	}
	c2 := store.CandidateRecord{
		ID: "cand_2", APIID: "api_2", Environment: "prod", BaseReleaseNo: 0, State: store.CandidateProposed,
		ProposedBy: "alice", DefinitionJSON: json.RawMessage(`{"sql":"SELECT 2"}`), DefinitionHash: "sha256:2",
		PolicyHash: "sha256:p2", RiskJSON: json.RawMessage(`{}`),
	}
	if err := st.CreateReleaseBatch(ctx, store.ReleaseBatch{ID: "batch_1", Name: "Batch 1", Creator: "alice", RequestHash: "rh1"}, []store.CandidateRecord{c1, c2}); err != nil {
		t.Fatalf("CreateReleaseBatch: %v", err)
	}
	if err := st.UpdateCandidateState(ctx, "cand_1", store.CandidateApproved, nil); err != nil {
		t.Fatalf("approve cand_1: %v", err)
	}
	if err := st.UpdateCandidateState(ctx, "cand_2", store.CandidateApproved, nil); err != nil {
		t.Fatalf("approve cand_2: %v", err)
	}
	if err := st.ActivateCandidates(ctx, []store.CandidateRecord{c1, c2}, "alice", "batch_1"); err != nil {
		t.Fatalf("ActivateCandidates: %v", err)
	}

	// Upsert two bindings, review both (keep one, revoke one) in one batch tx.
	if err := st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "cons_1", Name: "App", Kind: "app", Status: store.StatusActive}); err != nil {
		t.Fatalf("UpsertConsumer: %v", err)
	}
	b1 := store.AccessBindingRecord{ID: "bind_1", ConsumerID: "cons_1", APIID: "api_1", Environment: "prod", AllowedFields: []string{"*"}, ApprovedBy: "alice"}
	b2 := store.AccessBindingRecord{ID: "bind_2", ConsumerID: "cons_1", APIID: "api_2", Environment: "prod", AllowedFields: []string{"*"}, ApprovedBy: "alice"}
	for _, b := range []store.AccessBindingRecord{b1, b2} {
		if err := st.UpsertBinding(ctx, b); err != nil {
			t.Fatalf("UpsertBinding %s: %v", b.ID, err)
		}
	}
	loaded1, err := st.GetBinding(ctx, "cons_1", "api_1", "prod")
	if err != nil || loaded1 == nil {
		t.Fatalf("GetBinding bind_1: %v", err)
	}
	loaded2, err := st.GetBinding(ctx, "cons_1", "api_2", "prod")
	if err != nil || loaded2 == nil {
		t.Fatalf("GetBinding bind_2: %v", err)
	}
	reviews := []store.GrantReview{
		{ID: "rev_1", BindingID: loaded1.ID, Fingerprint: store.GrantFingerprint(*loaded1, 1), Actor: "alice", Decision: store.GrantRetain, Note: "ok"},
		{ID: "rev_2", BindingID: loaded2.ID, Fingerprint: store.GrantFingerprint(*loaded2, 1), Actor: "alice", Decision: store.GrantRevoke, Note: "stale"},
	}
	if err := st.SaveGrantReviews(ctx, reviews, nil); err != nil {
		t.Fatalf("SaveGrantReviews: %v", err)
	}

	// Revoke author token (exercises nil details metadata parity in revokeByID).
	if err := st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "tok_1", AccountID: "alice", Name: "cli", Prefix: "bsa_1", TokenHash: "hash_1"}); err != nil {
		t.Fatalf("CreateAuthorToken: %v", err)
	}
	if err := st.RevokeAuthorToken(ctx, "tok_1", "alice"); err != nil {
		t.Fatalf("RevokeAuthorToken: %v", err)
	}

	if err := st.VerifyAuditChain(ctx); err != nil {
		t.Fatalf("VerifyAuditChain failed: %v", err)
	}
	missing, err := st.MissingGovernanceAudit(ctx)
	if err != nil {
		t.Fatalf("MissingGovernanceAudit: %v", err)
	}
	if len(missing) != 0 {
		t.Fatalf("expected 0 missing governance audits, got %+v", missing)
	}
	events, err := st.ListAuditEvents(ctx, 0)
	if err != nil {
		t.Fatalf("ListAuditEvents: %v", err)
	}
	// 2 proposed + 2 activated + 2 binding upserts + 2 grant reviews + 1 binding revoked + 1 token revoked = 10
	if len(events) != 10 {
		t.Fatalf("expected 10 audit events, got %d", len(events))
	}
	for i, ev := range events {
		if ev.Seq != int64(i+1) {
			t.Fatalf("expected contiguous seq %d, got %d", i+1, ev.Seq)
		}
	}
}
