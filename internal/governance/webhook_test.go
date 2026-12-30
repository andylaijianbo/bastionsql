package governance

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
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

func TestWebhookSendTestRetriesAndReportsUpstreamStatus(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:gov_webhook_test_retry?mode=memory&cache=shared", migrations.FS, kr, []byte("gov-webhook-hmac-retry-012345678"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	var mu sync.Mutex
	hits := 0
	recv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		hits++
		n := hits
		mu.Unlock()
		// Fail the first attempt, succeed afterwards, to prove the test
		// delivery retries transient upstream failures.
		if n == 1 {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer recv.Close()
	if err := st.UpsertWebhook(ctx, store.WebhookRecord{
		ID: "wh_retry", Name: "Retry", URL: recv.URL, Events: []string{"webhook.test"},
		Enabled: true, CreatedBy: "admin",
	}); err != nil {
		t.Fatalf("UpsertWebhook: %v", err)
	}
	disp := NewWebhookDispatcher(st, recv.Client(), nil)
	defer func() { _ = disp.Close() }()
	status, err := disp.SendTest(ctx, "wh_retry")
	if err != nil || status != http.StatusOK {
		t.Fatalf("expected retry to recover after a transient 500: status=%d err=%v", status, err)
	}
	mu.Lock()
	got := hits
	mu.Unlock()
	if got != 2 {
		t.Fatalf("expected 2 attempts (one failure, one success), got %d", got)
	}

	// An endpoint that keeps failing is attempted WebhookMaxAttempts times and
	// reports the upstream status rather than a transport error.
	var failHits atomic.Int32
	failing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		failHits.Add(1)
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer failing.Close()
	if err := st.UpsertWebhook(ctx, store.WebhookRecord{
		ID: "wh_fail", Name: "Fail", URL: failing.URL, Events: []string{"webhook.test"},
		Enabled: true, CreatedBy: "admin",
	}); err != nil {
		t.Fatalf("UpsertWebhook: %v", err)
	}
	status, err = disp.SendTest(ctx, "wh_fail")
	if err == nil || status != http.StatusBadGateway {
		t.Fatalf("expected upstream status 502 with an error, got status=%d err=%v", status, err)
	}
	if err.Error() != "webhook returned HTTP 502" {
		t.Fatalf("unexpected error text: %v", err)
	}
	if got := failHits.Load(); got != WebhookMaxAttempts {
		t.Fatalf("expected %d attempts, got %d", WebhookMaxAttempts, got)
	}

	// Transport errors must not leak the webhook URL (which may carry a secret).
	closed := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	closedURL := closed.URL + "/hook?token=topsecret"
	closed.Close()
	if err := st.UpsertWebhook(ctx, store.WebhookRecord{
		ID: "wh_closed", Name: "Closed", URL: closedURL, Events: []string{"webhook.test"},
		Enabled: true, CreatedBy: "admin",
	}); err != nil {
		t.Fatalf("UpsertWebhook: %v", err)
	}
	_, err = disp.SendTest(ctx, "wh_closed")
	if err == nil {
		t.Fatal("expected an error for an unreachable endpoint")
	}
	if strings.Contains(err.Error(), "topsecret") || strings.Contains(err.Error(), closedURL) {
		t.Fatalf("transport error must not include the webhook URL: %v", err)
	}
}

func TestWebhookQueueOverflow(t *testing.T) {
	d := &WebhookDispatcher{ch: make(chan store.DomainEvent, 1)}
	d.Enqueue(store.DomainEvent{ID: "first", Type: "test"})
	d.Enqueue(store.DomainEvent{ID: "second", Type: "test"})
	if d.DroppedEvents() != 1 || (<-d.ch).ID != "first" || d.lastDropWarning.Load() == 0 {
		t.Fatal("queue overflow must preserve the queued event and report one drop")
	}
	d.Enqueue(store.DomainEvent{ID: "third", Type: "test"})
	if d.DroppedEvents() != 1 {
		t.Fatal("accepted events must not count as drops")
	}
}

func TestWebhookOutboxDeliversBurstOverChannelCapacity(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, filepath.Join(t.TempDir(), "outbox_burst.db"), migrations.FS, kr, []byte("gov-webhook-burst-hmac-012345678"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	release := make(chan struct{})
	var delivered atomic.Int32
	recv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		<-release
		delivered.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer recv.Close()
	if err := st.UpsertWebhook(ctx, store.WebhookRecord{
		ID: "wh_burst", Name: "Burst", URL: recv.URL, Events: []string{"burst.*"},
		Enabled: true, CreatedBy: "admin",
	}); err != nil {
		t.Fatalf("UpsertWebhook: %v", err)
	}

	disp := NewWebhookDispatcher(st, recv.Client(), nil)
	defer func() { _ = disp.Close() }()

	// Exceed the old 256-event in-memory channel capacity while workers are blocked.
	const total = 300
	for i := 0; i < total; i++ {
		disp.Enqueue(store.DomainEvent{
			ID:        fmt.Sprintf("evt_burst_%d", i),
			Type:      "burst.event",
			EmittedAt: time.Now().UTC(),
		})
	}
	if drops := disp.DroppedEvents(); drops != 0 {
		t.Fatalf("expected 0 dropped events with durable outbox, got %d", drops)
	}

	close(release)
	deadline := time.Now().Add(15 * time.Second)
	for delivered.Load() < total && time.Now().Before(deadline) {
		time.Sleep(25 * time.Millisecond)
	}
	if got := delivered.Load(); got != total {
		t.Fatalf("expected all %d burst events delivered, got %d", total, got)
	}
}

func TestWebhookOutboxSurvivesRestartAndRetriesBounded(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "outbox_restart.db")
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	hmacKey := []byte("gov-webhook-restart-hmac-0123456")

	var delivered atomic.Int32
	recv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		delivered.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer recv.Close()

	st1, err := sqlite.NewStore(ctx, dbPath, migrations.FS, kr, hmacKey)
	if err != nil {
		t.Fatalf("NewStore 1: %v", err)
	}
	if err := st1.UpsertWebhook(ctx, store.WebhookRecord{
		ID: "wh_restart", Name: "Restart", URL: recv.URL, Events: []string{"release.*"},
		Enabled: true, CreatedBy: "admin",
	}); err != nil {
		t.Fatalf("UpsertWebhook: %v", err)
	}
	// Persist directly through Enqueue on a dispatcher with no active worker running.
	d1 := &WebhookDispatcher{store: st1, owner: "inst_old"}
	for i := 0; i < 5; i++ {
		d1.Enqueue(store.DomainEvent{
			ID:        fmt.Sprintf("evt_restart_%d", i),
			Type:      "release.activated",
			EmittedAt: time.Now().UTC(),
		})
	}
	if err := st1.Close(); err != nil {
		t.Fatalf("close store 1: %v", err)
	}

	// Reopen the store and start a brand-new dispatcher; all 5 events must deliver.
	st2, err := sqlite.NewStore(ctx, dbPath, migrations.FS, kr, hmacKey)
	if err != nil {
		t.Fatalf("NewStore 2: %v", err)
	}
	defer func() { _ = st2.Close() }()
	d2 := NewWebhookDispatcher(st2, recv.Client(), nil)
	defer func() { _ = d2.Close() }()

	deadline := time.Now().Add(5 * time.Second)
	for delivered.Load() < 5 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if got := delivered.Load(); got != 5 {
		t.Fatalf("expected 5 outbox events delivered after restart, got %d", got)
	}
}

func TestWebhookOutboxFailsAfterMaxAttempts(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("gov-webhook-maxatt-hmac-01234567"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	var hits atomic.Int32
	failing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer failing.Close()
	if err := st.UpsertWebhook(ctx, store.WebhookRecord{
		ID: "wh_outbox_fail", Name: "Fail", URL: failing.URL, Events: []string{"release.*"},
		Enabled: true, CreatedBy: "admin",
	}); err != nil {
		t.Fatalf("UpsertWebhook: %v", err)
	}

	d := &WebhookDispatcher{store: st, client: failing.Client(), owner: "inst_fail"}
	d.Enqueue(store.DomainEvent{ID: "evt_outbox_fail", Type: "release.activated", EmittedAt: time.Now().UTC()})

	// Simulate WebhookMaxAttempts outbox claim/process cycles without sleeping for backoff.
	for attempt := 1; attempt <= WebhookMaxAttempts; attempt++ {
		claimTime := time.Now().UTC().Add(time.Duration(attempt*attempt+1) * time.Second)
		rows, err := st.ClaimWebhookOutbox(ctx, d.owner, claimTime, claimTime.Add(time.Minute), 1)
		if err != nil || len(rows) != 1 || rows[0].Attempts != attempt {
			t.Fatalf("attempt %d: expected 1 claimed row, got len=%d rows=%+v err=%v", attempt, len(rows), rows, err)
		}
		d.processOutboxRecord(rows[0])
	}
	if got := hits.Load(); got != WebhookMaxAttempts {
		t.Fatalf("expected exactly %d total HTTP attempts, got %d", WebhookMaxAttempts, got)
	}
	// After max attempts, the row must be marked failed and never claimed again.
	rows, err := st.ClaimWebhookOutbox(ctx, "inst_other", time.Now().UTC().Add(24*time.Hour), time.Now().UTC().Add(25*time.Hour), 10)
	if err != nil || len(rows) != 0 {
		t.Fatalf("expected failed outbox row not to be reclaimed, got rows=%+v err=%v", rows, err)
	}
}
