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

func TestPurgeInvocationsRespectsCutoff(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("purge-invocations-secret-32-bytes!"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("purge-invocations-hmac-32-bytes!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	for _, id := range []string{"inv_old1", "inv_old2", "inv_new"} {
		if err := st.RecordInvocationsBatch(ctx, []store.InvocationRecord{{
			ID: id, APIID: "orders", Channel: "http", Outcome: "success", TraceID: "tr_" + id,
		}}); err != nil {
			t.Fatalf("RecordInvocation(%s): %v", id, err)
		}
	}
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE invocations SET created_at = datetime('now', '-120 days') WHERE id IN ('inv_old1', 'inv_old2')`); err != nil {
		t.Fatalf("age rows: %v", err)
	}

	deleted, err := st.PurgeInvocations(ctx, time.Now().UTC().AddDate(0, 0, -90), 10)
	if err != nil {
		t.Fatalf("PurgeInvocations: %v", err)
	}
	if deleted != 2 {
		t.Fatalf("expected 2 purged rows, got %d", deleted)
	}
	remaining, err := st.ListInvocationsByTrace(ctx, "", "", 10)
	if err != nil {
		t.Fatalf("ListInvocations: %v", err)
	}
	if len(remaining) != 1 || remaining[0].ID != "inv_new" {
		t.Fatalf("expected only inv_new to remain, got %+v", remaining)
	}

	// A second pass finds nothing to delete.
	if again, err := st.PurgeInvocations(ctx, time.Now().UTC().AddDate(0, 0, -90), 10); err != nil || again != 0 {
		t.Fatalf("expected clean second purge, got n=%d err=%v", again, err)
	}
}
