package governance

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func intPtr(v int) *int { return &v }

func TestDetectUsageAnomalies(t *testing.T) {
	current := []store.ConsumerUsageRow{
		{ConsumerID: "c-surge", Requests: 120, Allowed: 120},
		{ConsumerID: "c-errors", Requests: 40, Allowed: 20, ErrorRate: 0.5, Denied: 20},
		{ConsumerID: "c-p95", Requests: 30, Allowed: 30, P95Ms: intPtr(1200)},
		{ConsumerID: "c-quiet", Requests: 5, Allowed: 5},
	}
	previous := []store.ConsumerUsageRow{
		{ConsumerID: "c-surge", Requests: 20, Allowed: 20},
		{ConsumerID: "c-errors", Requests: 40, Allowed: 38, ErrorRate: 0.05},
		{ConsumerID: "c-p95", Requests: 30, Allowed: 30, P95Ms: intPtr(200)},
		{ConsumerID: "c-quiet", Requests: 6, Allowed: 6},
	}
	got := DetectUsageAnomalies(current, previous)
	rules := map[string]string{}
	for _, a := range got {
		rules[a.ConsumerID] = a.Rule
	}
	if rules["c-surge"] != "call_surge" || rules["c-errors"] != "error_rate_spike" || rules["c-p95"] != "p95_spike" {
		t.Fatalf("unexpected anomaly rules: %+v", got)
	}
	if _, found := rules["c-quiet"]; found {
		t.Fatalf("quiet consumer must not be flagged: %+v", got)
	}
	single := DetectUsageAnomalies(
		[]store.ConsumerUsageRow{{ConsumerID: "c", Requests: 25, Allowed: 10, ErrorRate: 0.6}},
		nil,
	)
	if len(single) != 1 || single[0].Rule != "high_error_rate" {
		t.Fatalf("expected high_error_rate without baseline: %+v", single)
	}
	if none := DetectUsageAnomalies([]store.ConsumerUsageRow{{ConsumerID: "c", Requests: 2, Allowed: 2}}, nil); len(none) != 0 {
		t.Fatalf("tiny samples must not alert: %+v", none)
	}
}

func seedSurgeInvocations(t *testing.T, st *sqlite.Store, now time.Time) {
	t.Helper()
	ctx := context.Background()
	var batch []store.InvocationRecord
	for i := 0; i < 60; i++ {
		batch = append(batch, store.InvocationRecord{
			ID:          "inv_cur_" + string(rune('a'+i%26)) + "_" + time.Unix(0, int64(i)).UTC().Format("150405.000000000"),
			ConsumerID:  "c-surge",
			APIID:       "orders",
			ReleaseNo:   1,
			Environment: "prod",
			Channel:     store.ChannelHTTP,
			Outcome:     store.OutcomeAllow,
			DurationMs:  10,
			RowCount:    1,
			ParamHash:   "h",
			TraceID:     "tr",
			CreatedAt:   now.Add(-time.Hour),
		})
	}
	if err := st.RecordInvocationsBatch(ctx, batch); err != nil {
		t.Fatalf("RecordInvocationsBatch: %v", err)
	}
}

func drainEvents(ch <-chan store.DomainEvent) []store.DomainEvent {
	var out []store.DomainEvent
	for {
		select {
		case ev := <-ch:
			if ev.Type == "usage.anomaly" {
				out = append(out, ev)
			}
		case <-time.After(50 * time.Millisecond):
			return out
		}
	}
}

func TestNotifyUsageAnomaliesDedupAcrossInstancesAndRestarts(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "anomaly.db")
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	hmacKey := []byte("anomaly-dedup-hmac-0123456789012")
	st, err := sqlite.NewStore(ctx, dbPath, migrations.FS, kr, hmacKey)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	now := time.Now().UTC()
	seedSurgeInvocations(t, st, now)

	ch, err := st.EventBus().Subscribe(ctx)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}

	svcA := NewService(st, nil, Options{})
	svcB := NewService(st, nil, Options{})

	if err := svcA.NotifyUsageAnomalies(ctx, now); err != nil {
		t.Fatalf("svcA.NotifyUsageAnomalies: %v", err)
	}
	if err := svcB.NotifyUsageAnomalies(ctx, now); err != nil {
		t.Fatalf("svcB.NotifyUsageAnomalies: %v", err)
	}
	events := drainEvents(ch)
	if len(events) != 1 {
		t.Fatalf("expected exactly 1 usage.anomaly event across two Service instances, got %d: %+v", len(events), events)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}

	// Simulate restart: reopen the same SQLite database with a brand-new Service.
	st2, err := sqlite.NewStore(ctx, dbPath, migrations.FS, kr, hmacKey)
	if err != nil {
		t.Fatalf("reopen NewStore: %v", err)
	}
	defer func() { _ = st2.Close() }()
	ch2, err := st2.EventBus().Subscribe(ctx)
	if err != nil {
		t.Fatalf("Subscribe after restart: %v", err)
	}
	svcRestart := NewService(st2, nil, Options{})
	if err := svcRestart.NotifyUsageAnomalies(ctx, now); err != nil {
		t.Fatalf("svcRestart.NotifyUsageAnomalies: %v", err)
	}
	if got := drainEvents(ch2); len(got) != 0 {
		t.Fatalf("expected 0 duplicate usage.anomaly events after restart, got %d: %+v", len(got), got)
	}
}

func TestClaimAnomalyAlertInMemoryFallback(t *testing.T) {
	svc := &Service{}
	ctx := context.Background()
	now := time.Now().UTC()
	if ok, err := svc.claimAnomalyAlert(ctx, "k1", now); err != nil || !ok {
		t.Fatalf("first nil-store claim should succeed: ok=%v err=%v", ok, err)
	}
	if ok, err := svc.claimAnomalyAlert(ctx, "k1", now); err != nil || ok {
		t.Fatalf("second nil-store claim should be deduped: ok=%v err=%v", ok, err)
	}
}
