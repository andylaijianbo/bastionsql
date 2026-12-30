package guardrails

import (
	"testing"
	"time"
)

func TestCircuitBreakerSnapshotCounters(t *testing.T) {
	now := time.Unix(1700000000, 0).UTC()
	cb := NewCircuitBreaker(2, 10*time.Second)
	cb.now = func() time.Time { return now }
	snap := func() map[string]CircuitSnapshot {
		out := map[string]CircuitSnapshot{}
		for _, s := range cb.Snapshot() {
			out[s.Key] = s
		}
		return out
	}
	if got := cb.Snapshot(); len(got) != 0 {
		t.Fatalf("empty breaker snapshot = %+v", got)
	}

	cb.RecordFailure("ds_b")
	if s := snap()["ds_b"]; s.State != CircuitClosed || s.Trips != 0 {
		t.Fatalf("one failure below threshold: %+v", s)
	}
	cb.RecordFailure("ds_b")
	cb.RecordFailure("ds_b") // already open: must not count a second trip
	_ = cb.Allow("ds_b")
	_ = cb.Allow("ds_b")
	if s := snap()["ds_b"]; s.State != CircuitOpen || s.Trips != 1 || s.Rejections != 2 {
		t.Fatalf("open circuit: %+v", s)
	}

	now = now.Add(11 * time.Second)
	if err := cb.Allow("ds_b"); err != nil {
		t.Fatalf("half-open probe: %v", err)
	}
	if err := cb.Allow("ds_b"); err == nil {
		t.Fatal("second probe must be rejected")
	}
	if s := snap()["ds_b"]; s.State != CircuitHalfOpen || s.Rejections != 3 {
		t.Fatalf("half-open: %+v", s)
	}
	cb.RecordFailure("ds_b") // failed probe reopens
	if s := snap()["ds_b"]; s.State != CircuitOpen || s.Trips != 2 {
		t.Fatalf("failed probe must count a trip: %+v", s)
	}

	now = now.Add(11 * time.Second)
	_ = cb.Allow("ds_b")
	cb.RecordSuccess("ds_b")
	cb.RecordFailure("ds_a")
	got := cb.Snapshot()
	if len(got) != 2 || got[0].Key != "ds_a" || got[1].Key != "ds_b" {
		t.Fatalf("snapshot must be sorted by key: %+v", got)
	}
	if s := got[1]; s.State != CircuitClosed || s.Trips != 2 || s.Rejections != 3 {
		t.Fatalf("recovered circuit must report closed and keep its counters: %+v", s)
	}
}

func TestCircuitBreakerClosedAllowStaysLockFree(t *testing.T) {
	cb := NewCircuitBreaker(5, time.Second)
	cb.RecordFailure("ds_1") // a slot below threshold keeps nonClosed at 0
	cb.mu.Lock()
	defer cb.mu.Unlock()
	done := make(chan error, 1)
	go func() { done <- cb.Allow("ds_1") }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Allow: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Allow on a closed breaker must not take the mutex")
	}
}
