package audit

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCheckpointRoundTripAndVerify(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audit-checkpoint.json")
	want := Checkpoint{Seq: 42, EventHash: "hmac-sha256:deadbeef", EventCreatedAt: "2026-12-08T00:00:00.000000Z"}
	if err := WriteCheckpoint(path, want); err != nil {
		t.Fatalf("WriteCheckpoint: %v", err)
	}
	got, err := ReadCheckpoint(path)
	if err != nil {
		t.Fatalf("ReadCheckpoint: %v", err)
	}
	if got.Seq != want.Seq || got.EventHash != want.EventHash || got.Version != CheckpointVersion || got.ExportedAt.IsZero() {
		t.Fatalf("unexpected checkpoint round trip: %+v", got)
	}
	if err := VerifyCheckpoint(*got, []Event{{Seq: 42, EventHash: "hmac-sha256:deadbeef"}}); err != nil {
		t.Fatalf("VerifyCheckpoint should accept the anchored event: %v", err)
	}
}

func TestCheckpointDetectsRewrittenChain(t *testing.T) {
	anchor := Checkpoint{Seq: 7, EventHash: "hmac-sha256:original"}
	if err := VerifyCheckpoint(anchor, []Event{{Seq: 7, EventHash: "hmac-sha256:rewritten"}}); err == nil {
		t.Fatalf("expected rewritten chain to fail checkpoint verification")
	}
	if err := VerifyCheckpoint(anchor, []Event{{Seq: 8, EventHash: "hmac-sha256:original"}}); err == nil {
		t.Fatalf("expected missing anchored sequence to fail checkpoint verification")
	}
}

func TestReadCheckpointRejectsInvalid(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bad.json")
	if err := os.WriteFile(path, []byte(`{"version":"bastionsql/audit-checkpoint/v1","seq":0}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadCheckpoint(path); err == nil {
		t.Fatalf("expected a checkpoint without seq/hash to be rejected")
	}
}
