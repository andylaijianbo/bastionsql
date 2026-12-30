package postgres_test

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"os"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/postgres"
)

func randomSchema(prefix string) string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return prefix + "_" + hex.EncodeToString(b[:])
}

func TestPostgresStoreMigrationsCryptoAuditAndListenNotify(t *testing.T) {
	pgURL := os.Getenv("BASTION_TEST_PG_URL")
	if pgURL == "" {
		t.Skip("BASTION_TEST_PG_URL not set; skipping real PG 16 integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	schema := randomSchema("bastion_m1")
	kr, err := crypto.NewKeyRing("k1", []byte("pg-test-secret-key-32-bytes-len"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	hmacKey := []byte("pg-test-hmac-key-32-bytes-length")

	storeA, err := postgres.NewStore(ctx, postgres.Options{
		ConnURL:      pgURL,
		Schema:       schema,
		MaxConns:     4,
		MigrationsFS: migrations.FS,
		KeyRing:      kr,
		HMACKey:      hmacKey,
	})
	if err != nil {
		t.Fatalf("NewStore A: %v", err)
	}
	defer func() {
		_, _ = storeA.Pool().Exec(context.Background(), `DROP SCHEMA IF EXISTS "`+schema+`" CASCADE`)
		_ = storeA.Close()
	}()

	storeB, err := postgres.NewStore(ctx, postgres.Options{
		ConnURL:  pgURL,
		Schema:   schema,
		MaxConns: 4,
		KeyRing:  kr,
		HMACKey:  hmacKey,
	})
	if err != nil {
		t.Fatalf("NewStore B: %v", err)
	}
	defer func() { _ = storeB.Close() }()

	// 1. Encrypted datasource round-trip
	err = storeA.UpsertDatasource(ctx, store.DatasourceRecord{
		ID:          "pg-prod",
		Name:        "Production PG",
		Dialect:     "postgresql",
		Environment: "prod",
		Status:      "connected",
	}, store.DatasourceConnection{
		ConnectionString: pgURL,
	})
	if err != nil {
		t.Fatalf("UpsertDatasource: %v", err)
	}
	rec, conn, err := storeB.GetDatasource(ctx, "pg-prod")
	if err != nil || rec == nil || conn == nil || conn.ConnectionString != pgURL {
		t.Fatalf("GetDatasource mismatch: rec=%#v conn=%#v err=%v", rec, conn, err)
	}

	// 2. Tamper-evident HMAC audit chain across instances
	if _, err := storeA.AppendAudit(ctx, audit.Event{
		EventID:      "evt-pg-1",
		ActorID:      "admin",
		Action:       "datasource.create",
		ResourceType: "datasource",
		ResourceID:   "pg-prod",
		Summary:      "Created pg-prod",
	}); err != nil {
		t.Fatalf("AppendAudit 1: %v", err)
	}
	if _, err := storeB.AppendAudit(ctx, audit.Event{
		EventID:      "evt-pg-2",
		ActorID:      "reviewer",
		Action:       "release.activate",
		ResourceType: "api",
		ResourceID:   "orders",
		Summary:      "Activated v1",
	}); err != nil {
		t.Fatalf("AppendAudit 2: %v", err)
	}
	if err := storeA.VerifyAuditChain(ctx); err != nil {
		t.Fatalf("VerifyAuditChain failed: %v", err)
	}

	// 3. Real cross-pool LISTEN/NOTIFY delivery
	subCtx, subCancel := context.WithCancel(ctx)
	defer subCancel()
	ch, err := storeB.EventBus().Subscribe(subCtx)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	// Subscribe registers locally. Prove that the other pool can reach this
	// listener before publishing the release event exactly once.
	ready, stop := context.WithTimeout(ctx, 3*time.Second)
	defer stop()
	retry := time.NewTicker(50 * time.Millisecond)
	defer retry.Stop()
probe:
	for {
		if err := storeA.EventBus().Publish(ready, store.DomainEvent{Type: "test.probe"}); err != nil {
			t.Fatalf("probe LISTEN readiness: %v", err)
		}
		select {
		case ev, ok := <-ch:
			if !ok {
				t.Fatal("subscription closed before LISTEN became ready")
			}
			if ev.Type == "test.probe" {
				break probe
			}
		case <-retry.C:
		case <-ready.Done():
			t.Fatal("storeB did not receive a LISTEN probe")
		}
	}

	if err := storeA.EventBus().Publish(ctx, store.DomainEvent{
		Type:        "release.activated",
		APIID:       "commerce-orders",
		Environment: "prod",
	}); err != nil {
		t.Fatalf("Publish: %v", err)
	}

	deadline := time.NewTimer(3 * time.Second)
	defer deadline.Stop()
	for {
		select {
		case ev, ok := <-ch:
			if !ok {
				t.Fatal("subscription closed before release delivery")
			}
			if ev.Type == "test.probe" {
				continue
			}
			if ev.Type != "release.activated" || ev.APIID != "commerce-orders" {
				t.Fatalf("unexpected domain event: %#v", ev)
			}
			return
		case <-deadline.C:
			t.Fatal("timed out waiting for PostgreSQL LISTEN/NOTIFY event on storeB")
		}
	}
}
