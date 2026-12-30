package guardrails

import (
	"strings"
	"testing"
	"time"
)

func TestLoopBreakerPGQueryUsesDeltaPlaceholder(t *testing.T) {
	lb := NewLoopBreaker(nil, 30*time.Second, 5)
	if lb.counter == nil || !strings.Contains(lb.counter.PGQuery(), "$3") || !strings.Contains(lb.counter.PGQuery(), "$4") {
		t.Fatalf("expected LoopBreaker PG query to bind $3 delta and $4 expiry parameters")
	}
}

func TestCircuitBreakerKeepsLockFreeFastPathOnSingleClosedFailure(t *testing.T) {
	cb := NewCircuitBreaker(5, 15*time.Second)
	cb.RecordFailure("transient-target")
	if cb.nonClosed.Load() != 0 {
		t.Fatalf("expected nonClosed=0 after 1 failure (threshold=5), got %d", cb.nonClosed.Load())
	}
	for i := 0; i < 4; i++ {
		cb.RecordFailure("transient-target")
	}
	if cb.nonClosed.Load() != 1 {
		t.Fatalf("expected nonClosed=1 after reaching threshold, got %d", cb.nonClosed.Load())
	}
	if err := cb.Allow("transient-target"); err == nil {
		t.Fatal("expected open circuit to reject request")
	}
	cb.RecordSuccess("transient-target")
	if cb.nonClosed.Load() != 0 {
		t.Fatalf("expected nonClosed=0 after recovery, got %d", cb.nonClosed.Load())
	}
}
