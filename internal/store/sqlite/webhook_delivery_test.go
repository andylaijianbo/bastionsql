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

func newDeliveryStore(t *testing.T) *sqlite.Store {
	t.Helper()
	kr, err := crypto.NewKeyRing("k1", []byte("webhook-delivery-secret-32-bytes!"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(context.Background(), ":memory:", migrations.FS, kr, []byte("webhook-delivery-hmac-32-bytes!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestWebhookDeliveryLeaseIsExclusive(t *testing.T) {
	ctx := context.Background()
	st := newDeliveryStore(t)
	now := time.Now().UTC()
	rec := store.WebhookDeliveryRecord{
		DeliveryKey: "wh_1:evt_1", WebhookID: "wh_1", EventID: "evt_1",
		EventType: "release.activated", Owner: "replica-a",
	}

	claimed, err := st.ClaimWebhookDelivery(ctx, rec, now, now.Add(time.Minute))
	if err != nil || !claimed {
		t.Fatalf("first claim should succeed: claimed=%v err=%v", claimed, err)
	}

	other := rec
	other.Owner = "replica-b"
	if claimed, err = st.ClaimWebhookDelivery(ctx, other, now, now.Add(time.Minute)); err != nil || claimed {
		t.Fatalf("second replica must not claim an active lease: claimed=%v err=%v", claimed, err)
	}

	// After the lease expires another replica may take over.
	later := now.Add(2 * time.Minute)
	if claimed, err = st.ClaimWebhookDelivery(ctx, other, later, later.Add(time.Minute)); err != nil || !claimed {
		t.Fatalf("expired lease should be claimable: claimed=%v err=%v", claimed, err)
	}
}

func TestWebhookDeliveryDeliveredIsFinal(t *testing.T) {
	ctx := context.Background()
	st := newDeliveryStore(t)
	now := time.Now().UTC()
	rec := store.WebhookDeliveryRecord{
		DeliveryKey: "wh_2:evt_2", WebhookID: "wh_2", EventID: "evt_2",
		EventType: "release.activated", Owner: "replica-a",
	}
	if ok, err := st.ClaimWebhookDelivery(ctx, rec, now, now.Add(time.Minute)); err != nil || !ok {
		t.Fatalf("claim failed: ok=%v err=%v", ok, err)
	}
	if err := st.CompleteWebhookDelivery(ctx, rec.DeliveryKey, rec.Owner, "delivered", now); err != nil {
		t.Fatalf("complete delivered: %v", err)
	}
	later := now.Add(24 * time.Hour)
	rec.Owner = "replica-b"
	if ok, err := st.ClaimWebhookDelivery(ctx, rec, later, later.Add(time.Minute)); err != nil || ok {
		t.Fatalf("delivered delivery must stay final: ok=%v err=%v", ok, err)
	}
}

func TestWebhookDeliveryFailedCanBeRetried(t *testing.T) {
	ctx := context.Background()
	st := newDeliveryStore(t)
	now := time.Now().UTC()
	rec := store.WebhookDeliveryRecord{
		DeliveryKey: "wh_3:evt_3", WebhookID: "wh_3", EventID: "evt_3",
		EventType: "release.activated", Owner: "replica-a",
	}
	if ok, err := st.ClaimWebhookDelivery(ctx, rec, now, now.Add(time.Minute)); err != nil || !ok {
		t.Fatalf("claim failed: ok=%v err=%v", ok, err)
	}
	if err := st.CompleteWebhookDelivery(ctx, rec.DeliveryKey, rec.Owner, "failed", now); err != nil {
		t.Fatalf("complete failed: %v", err)
	}
	rec.Owner = "replica-b"
	if ok, err := st.ClaimWebhookDelivery(ctx, rec, now.Add(time.Minute), now.Add(2*time.Minute)); err != nil || !ok {
		t.Fatalf("failed delivery should be retryable: ok=%v err=%v", ok, err)
	}
}

func TestPruneWebhookDeliveries(t *testing.T) {
	ctx := context.Background()
	st := newDeliveryStore(t)
	old := time.Now().UTC().Add(-48 * time.Hour)
	rec := store.WebhookDeliveryRecord{
		DeliveryKey: "wh_4:evt_4", WebhookID: "wh_4", EventID: "evt_4",
		EventType: "release.activated", Owner: "replica-a",
	}
	if ok, err := st.ClaimWebhookDelivery(ctx, rec, old, old.Add(time.Minute)); err != nil || !ok {
		t.Fatalf("claim failed: ok=%v err=%v", ok, err)
	}
	if err := st.CompleteWebhookDelivery(ctx, rec.DeliveryKey, rec.Owner, "delivered", old); err != nil {
		t.Fatalf("complete: %v", err)
	}
	n, err := st.PruneWebhookDeliveries(ctx, time.Now().UTC().Add(-24*time.Hour))
	if err != nil || n != 1 {
		t.Fatalf("expected one pruned row, got n=%d err=%v", n, err)
	}
}
