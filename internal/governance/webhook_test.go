package governance

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	"github.com/bastionsql/bastionsql/internal/store/migrations"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
)

func TestWebhookDeliveryIsDeduplicatedAcrossReplicas(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:gov_webhook_dedup?mode=memory&cache=shared", migrations.FS, kr, []byte("gov-webhook-dedup-hmac-01234567"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	var mu sync.Mutex
	deliveries := 0
	recv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		deliveries++
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer recv.Close()
	if err := st.UpsertWebhook(ctx, store.WebhookRecord{
		ID: "wh_dedup", Name: "Dedup", URL: recv.URL, Events: []string{"candidate.*"},
		Enabled: true, CreatedBy: "admin",
	}); err != nil {
		t.Fatalf("UpsertWebhook: %v", err)
	}

	a := NewWebhookDispatcher(st, recv.Client(), nil)
	defer func() { _ = a.Close() }()
	b := NewWebhookDispatcher(st, recv.Client(), nil)
	defer func() { _ = b.Close() }()

	if err := st.EventBus().Publish(ctx, store.DomainEvent{Type: "candidate.proposed", APIID: "orders", EmittedAt: time.Now().UTC()}); err != nil {
		t.Fatalf("Publish: %v", err)
	}
	count := func() int { mu.Lock(); defer mu.Unlock(); return deliveries }
	// Wait for the first delivery however slow the machine is, then give the
	// other replica time to (wrongly) deliver again before checking.
	for deadline := time.Now().Add(5 * time.Second); count() == 0 && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(300 * time.Millisecond)
	if n := count(); n != 1 {
		t.Fatalf("expected exactly one delivery across replicas, got %d", n)
	}
}

func TestWebhookDispatcherDeliveryAndSignature(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:gov_webhook_test?mode=memory&cache=shared", migrations.FS, kr, []byte("gov-webhook-hmac-test-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	var mu sync.Mutex
	var gotEvents []string
	var gotSig string
	var gotBody []byte
	recv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotEvents = append(gotEvents, r.Header.Get("X-Bastion-Event"))
		gotSig = r.Header.Get("X-Bastion-Signature-256")
		gotBody = b
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer recv.Close()

	secret := "whsec_test_secret_12345"
	if err := st.UpsertWebhook(ctx, store.WebhookRecord{
		ID: "wh_1", Name: "Ops Hook", URL: recv.URL, Events: []string{"candidate.*", "webhook.test"},
		Secret: secret, Enabled: true, CreatedBy: "admin",
	}); err != nil {
		t.Fatalf("UpsertWebhook: %v", err)
	}

	disp := NewWebhookDispatcher(st, recv.Client(), nil)
	defer func() { _ = disp.Close() }()

	status, err := disp.SendTest(ctx, "wh_1")
	if err != nil || status != http.StatusOK {
		t.Fatalf("SendTest failed: status=%d err=%v", status, err)
	}
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write(gotBody)
	wantSig := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	if gotSig != wantSig {
		t.Fatalf("signature mismatch: got %q want %q", gotSig, wantSig)
	}

	_ = st.EventBus().Publish(ctx, store.DomainEvent{Type: "candidate.proposed", APIID: "orders", EmittedAt: time.Now().UTC()})
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(gotEvents)
		mu.Unlock()
		if n >= 2 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(gotEvents) < 2 || gotEvents[1] != "candidate.proposed" {
		t.Fatalf("expected async candidate.proposed delivery, got %+v", gotEvents)
	}
}
