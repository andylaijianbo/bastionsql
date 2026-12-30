package sqlite_test

import (
	"context"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func newRuntimeStateStore(t *testing.T) *sqlite.Store {
	t.Helper()
	kr, err := crypto.NewKeyRing("k1", []byte("runtime-state-secret-32-bytes!!!"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(context.Background(), ":memory:", migrations.FS, kr, []byte("runtime-state-hmac-32-bytes!!!!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestClaimAlertDedup(t *testing.T) {
	ctx := context.Background()
	st := newRuntimeStateStore(t)

	exp := time.Now().UTC().Add(time.Hour)
	ok, err := st.ClaimAlertDedup(ctx, "2026-12-23|c1|call_surge", exp)
	if err != nil || !ok {
		t.Fatalf("first claim should succeed: ok=%v err=%v", ok, err)
	}
	ok, err = st.ClaimAlertDedup(ctx, "2026-12-23|c1|call_surge", exp)
	if err != nil || ok {
		t.Fatalf("second claim within TTL must return false: ok=%v err=%v", ok, err)
	}

	// Expired key can be re-claimed and stale rows are pruned.
	past := time.Now().UTC().Add(-time.Minute)
	ok, err = st.ClaimAlertDedup(ctx, "2026-12-20|c2|high_error_rate", past)
	if err != nil || !ok {
		t.Fatalf("insert expired key should succeed: ok=%v err=%v", ok, err)
	}
	ok, err = st.ClaimAlertDedup(ctx, "2026-12-20|c2|high_error_rate", exp)
	if err != nil || !ok {
		t.Fatalf("expired key should be re-claimable: ok=%v err=%v", ok, err)
	}
}

func TestWebhookOutboxLifecycle(t *testing.T) {
	ctx := context.Background()
	st := newRuntimeStateStore(t)
	now := time.Now().UTC()

	rec := store.WebhookOutboxRecord{
		ID:            "evt_outbox_1",
		EventType:     "candidate.proposed",
		APIID:         "orders",
		ResourceID:    "c1",
		PayloadJSON:   `{"id":"evt_outbox_1","type":"candidate.proposed"}`,
		NextAttemptAt: now,
	}
	if err := st.EnqueueWebhookOutbox(ctx, rec); err != nil {
		t.Fatalf("EnqueueWebhookOutbox: %v", err)
	}
	// Duplicate ID must be ignored without error.
	if err := st.EnqueueWebhookOutbox(ctx, rec); err != nil {
		t.Fatalf("duplicate EnqueueWebhookOutbox: %v", err)
	}

	// Future item must not be claimed yet.
	future := rec
	future.ID = "evt_outbox_future"
	future.NextAttemptAt = now.Add(time.Hour)
	if err := st.EnqueueWebhookOutbox(ctx, future); err != nil {
		t.Fatalf("EnqueueWebhookOutbox future: %v", err)
	}

	// Replica A claims the due row.
	claimed, err := st.ClaimWebhookOutbox(ctx, "replica-a", now, now.Add(time.Minute), 10)
	if err != nil || len(claimed) != 1 || claimed[0].ID != rec.ID || claimed[0].Attempts != 1 {
		t.Fatalf("expected 1 claimed row for replica-a with attempts=1, got len=%d rows=%+v err=%v", len(claimed), claimed, err)
	}

	// Replica B must not see the leased row.
	other, err := st.ClaimWebhookOutbox(ctx, "replica-b", now, now.Add(time.Minute), 10)
	if err != nil || len(other) != 0 {
		t.Fatalf("replica-b must not claim leased row: len=%d err=%v", len(other), err)
	}

	// Wrong owner cannot complete or reschedule the row.
	if err := st.CompleteWebhookOutbox(ctx, rec.ID, "replica-b", now); err != nil {
		t.Fatalf("CompleteWebhookOutbox wrong owner: %v", err)
	}
	// After lease expiry, replica-b can reclaim and reschedule with backoff.
	afterLease := now.Add(2 * time.Minute)
	reclaimed, err := st.ClaimWebhookOutbox(ctx, "replica-b", afterLease, afterLease.Add(time.Minute), 10)
	if err != nil || len(reclaimed) != 1 || reclaimed[0].Attempts != 2 {
		t.Fatalf("expected lease takeover with attempts=2, got rows=%+v err=%v", reclaimed, err)
	}
	backoffAt := afterLease.Add(5 * time.Minute)
	if err := st.RescheduleWebhookOutbox(ctx, rec.ID, "replica-b", reclaimed[0].Attempts, backoffAt, false, afterLease); err != nil {
		t.Fatalf("RescheduleWebhookOutbox: %v", err)
	}
	if due, err := st.ClaimWebhookOutbox(ctx, "replica-a", afterLease, afterLease.Add(time.Minute), 10); err != nil || len(due) != 0 {
		t.Fatalf("backoff row must not be due yet: len=%d err=%v", len(due), err)
	}

	// When backoff expires, claim attempt 3 and mark delivered.
	finalClaim, err := st.ClaimWebhookOutbox(ctx, "replica-a", backoffAt, backoffAt.Add(time.Minute), 10)
	if err != nil || len(finalClaim) != 1 || finalClaim[0].Attempts != 3 {
		t.Fatalf("expected final claim attempts=3, got rows=%+v err=%v", finalClaim, err)
	}
	if err := st.CompleteWebhookOutbox(ctx, rec.ID, "replica-a", backoffAt); err != nil {
		t.Fatalf("CompleteWebhookOutbox: %v", err)
	}
	if due, err := st.ClaimWebhookOutbox(ctx, "replica-b", backoffAt.Add(time.Hour), backoffAt.Add(2*time.Hour), 10); err != nil || len(due) != 1 || due[0].ID != future.ID {
		t.Fatalf("delivered row must stay closed; expected only future row, got rows=%+v err=%v", due, err)
	}
}
