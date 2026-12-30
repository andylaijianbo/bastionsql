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

func newTestSQLiteLedger(t *testing.T, name string) *Ledger {
	t.Helper()
	ctx := context.Background()
	db, err := sqlite.OpenMemory(ctx, name)
	if err != nil {
		t.Fatalf("OpenMemory: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if _, err := sqlstore.Migrate(ctx, db, migrations.FS, "sqlite", sqldialect.SQLiteDialect{}); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return NewSQLiteLedger(db)
}

func assertBastionCode(t *testing.T, err error, wantCode string) {
	t.Helper()
	be, ok := berr.AsBastionError(err)
	if !ok || be.Code != wantCode {
		t.Fatalf("expected %s, got %v", wantCode, err)
	}
}

func TestLedgerRenewExtendsLeaseWhileOwner(t *testing.T) {
	ctx := context.Background()
	l := newTestSQLiteLedger(t, "idem_renew_owner")
	req := ClaimRequest{DatasourceID: "ds1", APIID: "api1", Key: "k-renew", Fingerprint: "fp-1", LeaseOwner: "w1", LeaseTTL: 200 * time.Millisecond}
	if res, err := l.Claim(ctx, req); err != nil || res.Status != ClaimAcquired {
		t.Fatalf("initial Claim = (%+v, %v), want acquired", res, err)
	}

	time.Sleep(120 * time.Millisecond)
	ok, err := l.Renew(ctx, "ds1", "api1", "k-renew", "w1", 2*time.Second)
	if err != nil || !ok {
		t.Fatalf("Renew by owner = (%v, %v), want (true, nil)", ok, err)
	}

	// Past the original 200ms lease, a concurrent claim must see IN_PROGRESS.
	time.Sleep(150 * time.Millisecond)
	other := req
	other.LeaseOwner = "w2"
	_, err = l.Claim(ctx, other)
	assertBastionCode(t, err, berr.CodeIdempotencyInProgress)

	if err := l.Complete(ctx, "ds1", "api1", "k-renew", 200, json.RawMessage(`{"ok":true}`), "w1"); err != nil {
		t.Fatalf("Complete by original owner after Renew: %v", err)
	}
}

func TestLedgerRenewNonOwnerDoesNotExtendLease(t *testing.T) {
	ctx := context.Background()
	l := newTestSQLiteLedger(t, "idem_renew_nonowner")
	req := ClaimRequest{DatasourceID: "ds1", APIID: "api1", Key: "k-nonowner", Fingerprint: "fp-1", LeaseOwner: "w1", LeaseTTL: 150 * time.Millisecond}
	if _, err := l.Claim(ctx, req); err != nil {
		t.Fatalf("Claim: %v", err)
	}

	ok, err := l.Renew(ctx, "ds1", "api1", "k-nonowner", "intruder", 5*time.Second)
	if err != nil || ok {
		t.Fatalf("non-owner Renew = (%v, %v), want (false, nil)", ok, err)
	}
	ok, err = l.Renew(ctx, "ds1", "api1", "k-nonowner", "", 5*time.Second)
	if err != nil || ok {
		t.Fatalf("empty-owner Renew = (%v, %v), want (false, nil)", ok, err)
	}

	time.Sleep(200 * time.Millisecond)
	other := req
	other.LeaseOwner = "w2"
	_, err = l.Claim(ctx, other)
	assertBastionCode(t, err, berr.CodeIdempotencyUncertain)
}

func TestLedgerRenewAfterTerminalStateReturnsFalse(t *testing.T) {
	ctx := context.Background()
	l := newTestSQLiteLedger(t, "idem_renew_terminal")

	for _, tc := range []struct {
		name     string
		terminal func(l *Ledger, key string) error
	}{
		{
			name: "completed",
			terminal: func(l *Ledger, key string) error {
				return l.Complete(ctx, "ds1", "api1", key, 200, json.RawMessage(`{"done":1}`), "w1")
			},
		},
		{
			name: "aborted",
			terminal: func(l *Ledger, key string) error {
				return l.Abort(ctx, "ds1", "api1", key, "EXEC_ERR", "w1")
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			key := "k-term-" + tc.name
			req := ClaimRequest{DatasourceID: "ds1", APIID: "api1", Key: key, Fingerprint: "fp", LeaseOwner: "w1", LeaseTTL: 5 * time.Second}
			if _, err := l.Claim(ctx, req); err != nil {
				t.Fatalf("Claim: %v", err)
			}
			if err := tc.terminal(l, key); err != nil {
				t.Fatalf("terminal transition: %v", err)
			}
			ok, err := l.Renew(ctx, "ds1", "api1", key, "w1", 30*time.Second)
			if err != nil || ok {
				t.Fatalf("Renew after %s = (%v, %v), want (false, nil)", tc.name, ok, err)
			}
			if tc.name == "completed" {
				res, err := l.Claim(ctx, req)
				if err != nil || res.Status != ClaimCompleted || string(res.ResponseJSON) != `{"done":1}` {
					t.Fatalf("completed replay after Renew = (%+v, %v)", res, err)
				}
			}
		})
	}
}
