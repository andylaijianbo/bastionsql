package idempotency

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqldialect"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlstore"
)

func TestSQLiteIdempotencyStateMachine(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.OpenMemory(ctx, "idem_sm")
	if err != nil {
		t.Fatalf("OpenMemory: %v", err)
	}
	defer func() { _ = db.Close() }()
	if _, err := sqlstore.Migrate(ctx, db, migrations.FS, "sqlite", sqldialect.SQLiteDialect{}); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	ledger := NewSQLiteLedger(db)

	if _, err := ledger.Claim(ctx, ClaimRequest{DatasourceID: "ds1", APIID: "api1", Key: "k-0", Fingerprint: "fp-0"}); err == nil {
		t.Fatal("a claim without a lease owner was accepted; replicas could not be told apart")
	}

	req := ClaimRequest{DatasourceID: "ds1", APIID: "api1", Key: "k-1", Fingerprint: "fp-1", LeaseOwner: "w1", LeaseTTL: 5 * time.Second}
	res, err := ledger.Claim(ctx, req)
	if err != nil || res.Status != ClaimAcquired {
		t.Fatalf("initial Claim = (%+v, %v), want acquired", res, err)
	}

	// Concurrent/duplicate while IN_FLIGHT -> CodeIdempotencyInProgress
	if _, err := ledger.Claim(ctx, req); err == nil {
		t.Fatalf("expected in-progress error")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeIdempotencyInProgress {
		t.Fatalf("want %s, got %v", berr.CodeIdempotencyInProgress, err)
	}

	// Mismatched fingerprint -> CodeValidationFailed
	badFP := req
	badFP.Fingerprint = "fp-other"
	if _, err := ledger.Claim(ctx, badFP); err == nil {
		t.Fatalf("expected fingerprint mismatch error")
	}

	// Complete -> subsequent claim returns cached result
	if err := ledger.Complete(ctx, "ds1", "api1", "k-1", 200, json.RawMessage(`{"ok":true}`), "w1"); err != nil {
		t.Fatalf("Complete: %v", err)
	}
	replay, err := ledger.Claim(ctx, req)
	if err != nil || replay.Status != ClaimCompleted || replay.ResponseStatus != 200 || string(replay.ResponseJSON) != `{"ok":true}` {
		t.Fatalf("expected completed replay, got (%+v, %v)", replay, err)
	}

	// Abort allows retry
	req2 := ClaimRequest{DatasourceID: "ds1", APIID: "api1", Key: "k-2", Fingerprint: "fp-2", LeaseOwner: "w1", LeaseTTL: 5 * time.Second}
	if _, err := ledger.Claim(ctx, req2); err != nil {
		t.Fatalf("Claim k-2: %v", err)
	}
	if err := ledger.Abort(ctx, "ds1", "api1", "k-2", "EXEC_ERR", "w1"); err != nil {
		t.Fatalf("Abort: %v", err)
	}
	if r2, err := ledger.Claim(ctx, req2); err != nil || r2.Status != ClaimAcquired {
		t.Fatalf("retry after Abort = (%+v, %v), want acquired", r2, err)
	}

	// MarkUncertain blocks replay
	if err := ledger.MarkUncertain(ctx, "ds1", "api1", "k-2", "TIMEOUT", "w1"); err != nil {
		t.Fatalf("MarkUncertain: %v", err)
	}
	if _, err := ledger.Claim(ctx, req2); err == nil {
		t.Fatalf("expected UNCERTAIN error")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeIdempotencyUncertain {
		t.Fatalf("want %s, got %v", berr.CodeIdempotencyUncertain, err)
	}

	// Expired in-flight lease automatically transitions to UNCERTAIN rather than blind replay
	req3 := ClaimRequest{DatasourceID: "ds1", APIID: "api1", Key: "k-3", Fingerprint: "fp-3", LeaseOwner: "w1", LeaseTTL: time.Millisecond}
	if _, err := ledger.Claim(ctx, req3); err != nil {
		t.Fatalf("Claim k-3: %v", err)
	}
	time.Sleep(15 * time.Millisecond)
	if _, err := ledger.Claim(ctx, req3); err == nil {
		t.Fatalf("expected expired lease to fail with UNCERTAIN")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeIdempotencyUncertain {
		t.Fatalf("want %s for expired lease, got %v", berr.CodeIdempotencyUncertain, err)
	}
}
