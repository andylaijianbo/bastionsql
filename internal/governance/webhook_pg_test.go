package governance

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/postgres"
)

// TestWebhookDeliveryDeduplicatedAcrossReplicasOnPostgres proves the lease
// table on a real PostgreSQL store: two dispatchers subscribed to the same
// LISTEN/NOTIFY event bus must deliver each event exactly once.
func TestWebhookDeliveryDeduplicatedAcrossReplicasOnPostgres(t *testing.T) {
	pgURL := os.Getenv("BASTION_TEST_PG_URL")
	if pgURL == "" {
		t.Skip("BASTION_TEST_PG_URL not set; skipping real PostgreSQL webhook lease test")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	var seed [4]byte
	_, _ = rand.Read(seed[:])
	schema := "bastion_wh_" + hex.EncodeToString(seed[:])

	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := postgres.NewStore(ctx, postgres.Options{
		ConnURL:      pgURL,
		Schema:       schema,
		MaxConns:     4,
		MigrationsFS: migrations.FS,
		KeyRing:      kr,
		HMACKey:      []byte("pg-webhook-dedup-hmac-01234567"),
	})
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() {
		_, _ = st.Pool().Exec(context.Background(), `DROP SCHEMA IF EXISTS "`+schema+`" CASCADE`)
		_ = st.Close()
	}()

	const events = 3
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
		ID: "wh_pg_dedup", Name: "PG Dedup", URL: recv.URL, Events: []string{"candidate.*"},
		Enabled: true, CreatedBy: "admin",
	}); err != nil {
		t.Fatalf("UpsertWebhook: %v", err)
	}

	a := NewWebhookDispatcher(st, recv.Client(), nil)
	defer func() { _ = a.Close() }()
	b := NewWebhookDispatcher(st, recv.Client(), nil)
	defer func() { _ = b.Close() }()

	for i := 0; i < events; i++ {
		if err := st.EventBus().Publish(ctx, store.DomainEvent{Type: "candidate.proposed", APIID: "orders", EmittedAt: time.Now().UTC()}); err != nil {
			t.Fatalf("Publish: %v", err)
		}
	}
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := deliveries
		mu.Unlock()
		if n >= events {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	time.Sleep(500 * time.Millisecond) // allow any duplicate delivery to arrive
	mu.Lock()
	defer mu.Unlock()
	if deliveries != events {
		t.Fatalf("expected exactly %d deliveries across replicas, got %d", events, deliveries)
	}
}
