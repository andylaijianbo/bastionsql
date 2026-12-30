package sqlite_test

import (
	"context"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func TestAuditMetadataMustBeSingleValidJSONValue(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatal(err)
	}
	st, err := sqlite.NewStore(ctx, "file:audit_meta_test?mode=memory&cache=shared", migrations.FS, kr, []byte("audit-meta-hmac-01234567890123"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	for _, bad := range []string{`{"a":1}{"evil":"tampered"}`, "not-json-at-all", "" + "{" + `"unterminated":`} {
		if _, err := st.AppendAudit(ctx, audit.Event{ActorID: "u1", Action: "test.badmeta", ResourceType: "test", ResourceID: "1", MetadataJSON: bad}); err == nil {
			t.Fatalf("AppendAudit accepted non-single-JSON metadata %q", bad)
		}
	}

	// Valid JSON object still lands on chain and chain verifies.
	if _, err := st.AppendAudit(ctx, audit.Event{ActorID: "u1", Action: "test.ok", ResourceType: "test", ResourceID: "1", MetadataJSON: `{"b":2,"a":1}`}); err != nil {
		t.Fatalf("valid metadata rejected: %v", err)
	}
	if err := st.VerifyAuditChain(ctx); err != nil {
		t.Fatalf("chain failed verification after valid insert: %v", err)
	}

	// audit.Record runs AFTER the business change committed. A client disconnect
	// (canceled request context) must not cause the audit event to be silently lost.
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	audit.Record(canceled, st, audit.Event{ActorID: "u1", Action: "test.after_cancel", ResourceType: "test", ResourceID: "2", MetadataJSON: "{}"})
	events, err := st.ListAuditEvents(ctx, 10)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, ev := range events {
		if ev.Action == "test.after_cancel" {
			found = true
		}
	}
	if !found {
		t.Fatal("post-commit audit event was lost because request context was canceled")
	}
}
