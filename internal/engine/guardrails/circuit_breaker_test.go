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

// A request admitted while the circuit was closed can finish after the
// circuit opened and a half-open probe started. Its outcome belongs to the
// old state and must not touch the probe.
func TestCircuitBreakerTokensIsolateHalfOpenProbe(t *testing.T) {
	now := time.Unix(1700000000, 0).UTC()
	cb := NewCircuitBreaker(2, 5*time.Second)
	cb.now = func() time.Time { return now }

	oldTok, err := cb.AllowToken("ds")
	if err != nil || oldTok == 0 {
		t.Fatalf("closed AllowToken = %d, %v", oldTok, err)
	}
	staleFailTok, _ := cb.AllowToken("ds")
	for i := 0; i < 2; i++ {
		tok, _ := cb.AllowToken("ds")
		cb.RecordFailureToken("ds", tok)
	}
	if _, err := cb.AllowToken("ds"); err == nil {
		t.Fatal("circuit should be open")
	}
	// A pre-open failure must not extend the open window.
	now = now.Add(4 * time.Second)
	cb.RecordFailureToken("ds", staleFailTok)
	now = now.Add(2 * time.Second)

	probe, err := cb.AllowToken("ds")
	if err != nil || probe == 0 || probe == oldTok {
		t.Fatalf("half-open probe = %d, %v (stale failure extended the open window?)", probe, err)
	}
	cb.ReleaseProbeToken("ds", oldTok)
	if _, err := cb.AllowToken("ds"); err == nil {
		t.Fatal("old permit released the half-open probe: a second probe was admitted")
	}
	cb.RecordSuccessToken("ds", oldTok)
	if snap := cb.Snapshot(); len(snap) != 1 || snap[0].State != CircuitHalfOpen {
		t.Fatalf("old permit success closed the circuit early: %+v", snap)
	}
	cb.RecordFailureToken("ds", oldTok)
	if snap := cb.Snapshot(); snap[0].State != CircuitHalfOpen || snap[0].Trips != 1 {
		t.Fatalf("old permit failure reopened the circuit: %+v", snap)
	}

	// The probe's own release frees the slot for the next probe.
	cb.ReleaseProbeToken("ds", probe)
	probe2, err := cb.AllowToken("ds")
	if err != nil || probe2 == probe {
		t.Fatalf("second probe = %d, %v", probe2, err)
	}
	cb.RecordSuccessToken("ds", probe) // released probe can no longer close it
	if snap := cb.Snapshot(); snap[0].State != CircuitHalfOpen {
		t.Fatalf("released probe closed the circuit: %+v", snap)
	}
	cb.RecordSuccessToken("ds", probe2)
	if cb.nonClosed.Load() != 0 {
		t.Fatalf("current probe success did not close the circuit")
	}

	// After recovery, a permit from before the open must not wipe the new
	// period's failure count.
	tok, _ := cb.AllowToken("ds")
	cb.RecordFailureToken("ds", tok)
	cb.RecordSuccessToken("ds", oldTok)
	tok, _ = cb.AllowToken("ds")
	cb.RecordFailureToken("ds", tok)
	if snap := cb.Snapshot(); snap[0].State != CircuitOpen || snap[0].Trips != 2 {
		t.Fatalf("stale success erased the new failure count: %+v", snap)
	}
}

func TestCircuitBreakerTokenZeroUsesLegacyMethods(t *testing.T) {
	now := time.Unix(1700000000, 0).UTC()
	cb := NewCircuitBreaker(1, 5*time.Second)
	cb.now = func() time.Time { return now }
	cb.RecordFailureToken("ds", 0)
	now = now.Add(6 * time.Second)
	if _, err := cb.AllowToken("ds"); err != nil {
		t.Fatal(err)
	}
	cb.ReleaseProbeToken("ds", 0)
	if _, err := cb.AllowToken("ds"); err != nil {
		t.Fatalf("token 0 did not release the probe: %v", err)
	}
	cb.RecordSuccessToken("ds", 0)
	if cb.nonClosed.Load() != 0 {
		t.Fatal("token 0 success did not close the circuit")
	}
}
