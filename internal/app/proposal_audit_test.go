package app

import (
	"context"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// A proposal and its audit event commit together, and reconciliation lists a
// candidate whose proposal event is missing.
func TestProposalAuditIsTransactionalAndReconciled(t *testing.T) {
	ctx := context.Background()
	st := newCheckpointStore(t)
	cand := store.CandidateRecord{ID: "cand_audit", APIID: "orders", Environment: "prod", State: store.CandidateProposed,
		ProposedBy: "alice", DefinitionJSON: []byte(`{"api":{"id":"orders"}}`), DefinitionHash: "h1"}
	if err := st.CreateCandidate(ctx, cand, map[string]any{"via": "test"}); err != nil {
		t.Fatalf("CreateCandidate: %v", err)
	}
	events, err := st.ListResourceAudit(ctx, "candidate", cand.ID, store.AuditCandidateProposed, 5)
	if err != nil || len(events) != 1 || events[0].ActorID != "alice" {
		t.Fatalf("proposal audit = %+v, %v; want one event by alice", events, err)
	}
	missing, err := st.MissingGovernanceAudit(ctx)
	if err != nil || len(missing) != 0 {
		t.Fatalf("missing after audited proposal = %+v, %v", missing, err)
	}

	if _, err := st.DB().ExecContext(ctx, `DELETE FROM audit_events WHERE resource_type='candidate'`); err != nil {
		t.Skipf("audit table is append-only here: %v", err)
	}
	missing, err = st.MissingGovernanceAudit(ctx)
	if err != nil || len(missing) != 1 || missing[0].Action != store.AuditCandidateProposed || missing[0].Resource != cand.ID {
		t.Fatalf("reconciliation did not report the unaudited candidate: %+v, %v", missing, err)
	}
}
