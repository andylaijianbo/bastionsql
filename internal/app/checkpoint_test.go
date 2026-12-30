package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func newCheckpointStore(t *testing.T) *sqlite.Store {
	t.Helper()
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("checkpoint-test-key-0123456789ab"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("checkpoint-test-hmac-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	if _, err := st.AppendAudit(ctx, audit.Event{Action: "test.event", ResourceType: "test", ResourceID: "1", Summary: "checkpoint test"}); err != nil {
		t.Fatalf("AppendAudit: %v", err)
	}
	return st
}

func TestWriteAuditCheckpointAnchorsChainTip(t *testing.T) {
	ctx := context.Background()
	st := newCheckpointStore(t)
	defer func() { _ = st.Close() }()

	path := filepath.Join(t.TempDir(), "audit-checkpoint.json")
	writeAuditCheckpoint(ctx, st, path, "", "", nil)
	cp, err := audit.ReadCheckpoint(path)
	if err != nil {
		t.Fatalf("ReadCheckpoint: %v", err)
	}
	if cp.Seq != 1 || cp.EventHash == "" {
		t.Fatalf("unexpected checkpoint: %+v", cp)
	}
	ev, err := st.GetAuditEvent(ctx, cp.Seq)
	if err != nil || ev == nil {
		t.Fatalf("GetAuditEvent: ev=%v err=%v", ev, err)
	}
	if err := audit.VerifyCheckpoint(*cp, []audit.Event{*ev}); err != nil {
		t.Fatalf("VerifyCheckpoint: %v", err)
	}
}

func TestWriteAuditCheckpointPostsToSink(t *testing.T) {
	ctx := context.Background()
	st := newCheckpointStore(t)
	defer func() { _ = st.Close() }()

	var gotPath, gotAuth string
	var got audit.Checkpoint
	sink := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Errorf("decode checkpoint: %v", err)
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer sink.Close()

	path := filepath.Join(t.TempDir(), "audit-checkpoint.json")
	writeAuditCheckpoint(ctx, st, path, sink.URL, "sink-token", sink.Client())

	if gotPath != "/" || gotAuth != "Bearer sink-token" {
		t.Fatalf("unexpected sink request: path=%q auth=%q", gotPath, gotAuth)
	}
	if got.Version != audit.CheckpointVersion || got.Seq != 1 || got.EventHash == "" {
		t.Fatalf("unexpected posted checkpoint: %+v", got)
	}
	if got.ExportedAt.IsZero() {
		t.Fatalf("posted checkpoint has no exportedAt: %+v", got)
	}
	if _, err := audit.ReadCheckpoint(path); err != nil {
		t.Fatalf("local checkpoint not written alongside sink: %v", err)
	}
}
