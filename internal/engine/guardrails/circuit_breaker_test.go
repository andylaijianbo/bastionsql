package guardrails

import (
	"testing"
	"time"
)

func TestCircuitBreakerTransitions(t *testing.T) {
	now := time.Unix(1700000000, 0).UTC()
	cb := NewCircuitBreaker(3, 10*time.Second)
	cb.now = func() time.Time { return now }

	for i := 0; i < 2; i++ {
		if err := cb.Allow("ds_1"); err != nil {
			t.Fatalf("unexpected open before threshold: %v", err)
		}
		cb.RecordFailure("ds_1")
	}
	if err := cb.Allow("ds_1"); err != nil {
		t.Fatalf("expected closed on 2nd failure, got %v", err)
	}
	cb.RecordFailure("ds_1") // 3rd failure opens circuit
	if err := cb.Allow("ds_1"); err == nil {
		t.Fatalf("expected circuit open after 3 failures")
	}

	// Independent key stays closed
	if err := cb.Allow("ds_2"); err != nil {
		t.Fatalf("independent key ds_2 should stay closed: %v", err)
	}

	// Advance past openWindow -> half-open permits 1 probe, rejects 2nd concurrent
	now = now.Add(11 * time.Second)
	if err := cb.Allow("ds_1"); err != nil {
		t.Fatalf("half-open probe should be allowed: %v", err)
	}
	if err := cb.Allow("ds_1"); err == nil {
		t.Fatalf("concurrent second probe in half-open should fail fast")
	}
	cb.RecordSuccess("ds_1")
	if err := cb.Allow("ds_1"); err != nil {
		t.Fatalf("expected circuit closed after probe success: %v", err)
	}
}

func TestCircuitBreakerHalfOpenReleaseProbe(t *testing.T) {
	now := time.Unix(1700000000, 0).UTC()
	cb := NewCircuitBreaker(1, 5*time.Second)
	cb.now = func() time.Time { return now }

	if err := cb.Allow("ds_x"); err != nil {
		t.Fatalf("Allow: %v", err)
	}
	cb.RecordFailure("ds_x") // opens circuit
	now = now.Add(6 * time.Second)

	// Acquire half-open probe, then simulate non-circuit error calling ReleaseProbe
	if err := cb.Allow("ds_x"); err != nil {
		t.Fatalf("half-open probe should be allowed: %v", err)
	}
	cb.ReleaseProbe("ds_x")

	// Must NOT stay wedged with probeInFlight=true
	if err := cb.Allow("ds_x"); err != nil {
		t.Fatalf("half-open probe wedged after ReleaseProbe: %v", err)
	}
	cb.RecordSuccess("ds_x")
	if cb.nonClosed.Load() != 0 {
		t.Fatalf("expected nonClosed=0 after RecordSuccess, got %d", cb.nonClosed.Load())
	}
}
