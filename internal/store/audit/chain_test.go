package audit_test

import (
	"testing"

	"github.com/bastionsql/bastionsql/internal/store/audit"
)

func TestAuditChainVerifyAndTamperDetection(t *testing.T) {
	key := []byte("audit-chain-hmac-secret-key-32b")
	e1 := audit.Event{
		Seq:          1,
		EventID:      "evt-1",
		ActorID:      "admin",
		Action:       "datasource.create",
		ResourceType: "datasource",
		ResourceID:   "pg-main",
		Summary:      "Created pg-main",
		MetadataJSON: "{}",
		PrevHash:     audit.GenesisHash,
		CreatedAt:    "2026-12-06T00:00:00Z",
	}
	h1, err := audit.ComputeEventHash(e1, key)
	if err != nil {
		t.Fatalf("ComputeEventHash e1: %v", err)
	}
	e1.EventHash = h1

	e2 := audit.Event{
		Seq:          2,
		EventID:      "evt-2",
		ActorID:      "reviewer",
		Action:       "candidate.approve",
		ResourceType: "candidate",
		ResourceID:   "cand-1",
		Summary:      "Approved cand-1",
		MetadataJSON: `{"env":"prod"}`,
		PrevHash:     e1.EventHash,
		CreatedAt:    "2026-12-06T00:01:00Z",
	}
	h2, err := audit.ComputeEventHash(e2, key)
	if err != nil {
		t.Fatalf("ComputeEventHash e2: %v", err)
	}
	e2.EventHash = h2

	if err := audit.VerifyChain([]audit.Event{e1, e2}, key); err != nil {
		t.Fatalf("expected valid chain, got: %v", err)
	}

	// Tamper summary on e1
	tampered := e1
	tampered.Summary = "Tampered"
	if err := audit.VerifyChain([]audit.Event{tampered, e2}, key); err == nil {
		t.Fatal("expected tamper detection failure")
	}

	// Reorder or skip e1
	if err := audit.VerifyChain([]audit.Event{e2}, key); err == nil {
		t.Fatal("expected broken prevHash failure when e1 omitted")
	}
}
