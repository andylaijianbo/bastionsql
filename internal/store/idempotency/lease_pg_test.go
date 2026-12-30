package idempotency_test

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/idempotency"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/postgres"
)

func TestPostgresLeaseUsesDatabaseClockAndRenewal(t *testing.T) {
	pgURL := os.Getenv("BASTION_TEST_PG_URL")
	if pgURL == "" {
		t.Skip("BASTION_TEST_PG_URL not set; skipping PostgreSQL lease clock/renewal test")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	kr, err := crypto.NewKeyRing("k1", []byte("pg-lease-clock-key-32-bytes!!!!!"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	schema := fmt.Sprintf("bastion_lease_%d", time.Now().UnixNano()%100000000000)
	st, err := postgres.NewStore(ctx, postgres.Options{
		ConnURL: pgURL, Schema: schema, MaxConns: 4, MigrationsFS: migrations.FS, KeyRing: kr, HMACKey: []byte("pg-lease-hmac-32-bytes-value!!!!"),
	})
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() {
		_, _ = st.Pool().Exec(context.Background(), `DROP SCHEMA IF EXISTS "`+schema+`" CASCADE`)
		_ = st.Close()
	}()

	l := idempotency.NewPostgresLedger(st.Pool())
	defer func() { _ = l.Close() }()

	var appNow, dbNow time.Time
	if err := st.Pool().QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&dbNow); err != nil {
		t.Fatalf("clock_timestamp: %v", err)
	}
	appNow = time.Now().UTC()

	const ttl = 3 * time.Second
	key := "pg-clock-lease-1"
	if res, err := l.Claim(ctx, idempotency.ClaimRequest{
		DatasourceID: "ds-pg", APIID: "api-pg", Key: key, Fingerprint: "fp", LeaseOwner: "owner-a", LeaseTTL: ttl,
	}); err != nil || res.Status != idempotency.ClaimAcquired {
		t.Fatalf("Claim = (%+v, %v), want acquired", res, err)
	}

	var leaseExp, createdAt time.Time
	if err := st.Pool().QueryRow(ctx, `SELECT lease_expires_at, created_at FROM write_idempotency WHERE idempotency_key=$1`, key).Scan(&leaseExp, &createdAt); err != nil {
		t.Fatalf("read lease_expires_at: %v", err)
	}
	// lease_expires_at must be anchored to the DB server clock, not app host time.
	if delta := leaseExp.Sub(dbNow); delta < ttl-500*time.Millisecond || delta > ttl+time.Second {
		t.Fatalf("lease_expires_at - clock_timestamp() = %v, want ~%v (DB clock domain)", delta, ttl)
	}
	if delta := leaseExp.Sub(appNow); delta < ttl-2*time.Second || delta > ttl+5*time.Second {
		t.Fatalf("lease_expires_at vs app clock skew check failed: delta=%v", delta)
	}

	// Renew extends expiry beyond the initial lease.
	time.Sleep(300 * time.Millisecond)
	ok, err := l.Renew(ctx, "ds-pg", "api-pg", key, "owner-a", 10*time.Second)
	if err != nil || !ok {
		t.Fatalf("Renew = (%v, %v), want (true, nil)", ok, err)
	}
	var renewedExp time.Time
	if err := st.Pool().QueryRow(ctx, `SELECT lease_expires_at FROM write_idempotency WHERE idempotency_key=$1`, key).Scan(&renewedExp); err != nil {
		t.Fatalf("read renewed lease_expires_at: %v", err)
	}
	if !renewedExp.After(leaseExp.Add(3 * time.Second)) {
		t.Fatalf("renewed lease_expires_at %v did not advance beyond original %v", renewedExp, leaseExp)
	}

	// Non-owner Renew returns false.
	if ok, err := l.Renew(ctx, "ds-pg", "api-pg", key, "other-owner", 10*time.Second); err != nil || ok {
		t.Fatalf("non-owner Renew = (%v, %v), want (false, nil)", ok, err)
	}

	if err := l.Complete(ctx, "ds-pg", "api-pg", key, 200, json.RawMessage(`{"ok":true}`), "owner-a"); err != nil {
		t.Fatalf("Complete: %v", err)
	}
	if ok, err := l.Renew(ctx, "ds-pg", "api-pg", key, "owner-a", 10*time.Second); err != nil || ok {
		t.Fatalf("Renew after Complete = (%v, %v), want (false, nil)", ok, err)
	}

	// PruneWriteIdempotency removes COMPLETED rows once older than cutoff.
	cutoff := time.Now().UTC().Add(1 * time.Minute)
	n, err := st.PruneWriteIdempotency(ctx, cutoff)
	if err != nil {
		t.Fatalf("PruneWriteIdempotency: %v", err)
	}
	if n != 1 {
		t.Fatalf("PruneWriteIdempotency deleted %d rows, want 1", n)
	}
}
