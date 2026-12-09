package executor_test

import (
	"context"
	"testing"
	"time"

	"github.com/bastionsql/bastionsql/internal/engine/executor"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	"github.com/bastionsql/bastionsql/internal/store/migrations"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
)

func TestDefaultStoreTicketVerifierApprovalAndSingleUse(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, "file:write_ticket_verifier_test?mode=memory&cache=shared", migrations.FS, kr, []byte("write-ticket-hmac-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	create := func(id, approvedBy string) {
		t.Helper()
		expires := time.Now().UTC().Add(time.Hour)
		if err := st.CreateWriteTicket(ctx, store.WriteTicketRecord{
			ID: id, APIID: "restock", Environment: "prod", MaxEstimatedRows: 10,
			RequestedBy: "author", ApprovedBy: approvedBy, Reason: "test", ExpiresAt: &expires,
		}); err != nil {
			t.Fatalf("CreateWriteTicket(%s): %v", id, err)
		}
	}

	verify := executor.DefaultStoreTicketVerifier(st)

	create("bsql_wtk_unapproved", "")
	if _, err := verify(ctx, "bsql_wtk_unapproved", "restock", "prod", 5); err == nil {
		t.Fatalf("expected unapproved ticket to be rejected")
	}

	create("bsql_wtk_approved", "reviewer")
	maxRows, err := verify(ctx, "bsql_wtk_approved", "restock", "prod", 5)
	if err != nil {
		t.Fatalf("first verification failed: %v", err)
	}
	if maxRows != 10 {
		t.Fatalf("expected ticket row limit 10, got %d", maxRows)
	}
	if _, err := verify(ctx, "bsql_wtk_approved", "restock", "prod", 5); err == nil {
		t.Fatalf("expected consumed ticket to be rejected on replay")
	}
}
