package guardrails

import (
	"fmt"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

type CircuitState int

const (
	CircuitClosed CircuitState = iota
	CircuitOpen
	CircuitHalfOpen
)

const maxCircuitSlots = 4096

// circuitStats are monotonic per-target counters. They outlive the slot,
// which RecordSuccess deletes when a target recovers.
type circuitStats struct {
	rejections, trips uint64
}

// CircuitSnapshot is one target's circuit state and lifetime counters.
type CircuitSnapshot struct {
	Key        string
	State      CircuitState
	Rejections uint64 // calls refused while open or while a half-open probe was in flight
	Trips      uint64 // transitions into open, including a failed half-open probe
}

type circuitSlot struct {
	state         CircuitState
	failures      int
	lastFailure   time.Time
	openedAt      time.Time
	probeInFlight bool
	// probeToken is the permit of the half-open probe in flight.
	probeToken uint64
	// minEpoch is the oldest permit epoch whose outcome still counts: permits
	// issued before the slot last opened (or before it was created) report on
	// a state that no longer exists.
	minEpoch uint64
}

// CircuitBreaker protects downstream databases and HTTP upstreams against cascading failures.
//
// Callers that can outlive a state change should use AllowToken and report
// the outcome with the token methods, so a request admitted before the
// circuit opened cannot release or close a later half-open probe.
type CircuitBreaker struct {
	threshold  int
	openWindow time.Duration
	now        func() time.Time
	// nonClosed counts only CircuitOpen/CircuitHalfOpen targets so a single
	// transient failure never disables the lock-free Allow fast path.
	nonClosed atomic.Int32
	hasSlots  atomic.Bool
	// epoch advances whenever a circuit opens or grants a half-open probe.
	// A permit token is epoch<<1, with the low bit set for a probe permit.
	epoch atomic.Uint64
	mu    sync.Mutex
	slots map[string]*circuitSlot
	stats map[string]*circuitStats
}

func NewCircuitBreaker(threshold int, openWindow time.Duration) *CircuitBreaker {
	if threshold <= 0 {
		threshold = 5
	}
	if openWindow <= 0 {
		openWindow = 15 * time.Second
	}
	cb := &CircuitBreaker{
		threshold:  threshold,
		openWindow: openWindow,
		now:        func() time.Time { return time.Now().UTC() },
		slots:      make(map[string]*circuitSlot),
		stats:      make(map[string]*circuitStats),
	}
	cb.epoch.Store(1)
	return cb
}

const probePermit = 1

func tokenEpoch(token uint64) uint64 { return token >> 1 }

func (cb *CircuitBreaker) Allow(key string) error {
	_, err := cb.AllowToken(key)
	return err
}

// AllowToken admits a call to key and returns its non-zero permit token, or
// an error (and token 0) while the circuit is open or a half-open probe is in
// flight. Report the outcome with ReleaseProbeToken, RecordSuccessToken or
// RecordFailureToken.
func (cb *CircuitBreaker) AllowToken(key string) (uint64, error) {
	if cb == nil || key == "" {
		return 1 << 1, nil
	}
	// Load the epoch before nonClosed: a circuit opens by publishing nonClosed
	// first and advancing the epoch second, so a permit that takes the fast
	// path during an open always carries a pre-open epoch.
	e := cb.epoch.Load()
	if cb.nonClosed.Load() == 0 {
		return e << 1, nil
	}
	now := cb.now()
	cb.mu.Lock()
	defer cb.mu.Unlock()
	s := cb.slots[key]
	if s == nil || s.state == CircuitClosed {
		return cb.epoch.Load() << 1, nil
	}
	if s.state == CircuitOpen {
		if now.Sub(s.openedAt) < cb.openWindow {
			cb.statsLocked(key).rejections++
			return 0, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Circuit breaker open for target %q", key), map[string]any{"retry": true, "circuitState": "open"}).
				WithRemediation("wait_recovery", "Downstream target experienced repeated failures; retry after cooldown.", true)
		}
		s.state = CircuitHalfOpen
		return cb.grantProbeLocked(s), nil
	}
	// Half-open: allow only one concurrent probe to avoid thundering herd on recovering target.
	if s.probeInFlight {
		cb.statsLocked(key).rejections++
		return 0, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Circuit breaker half-open probe in flight for %q", key), map[string]any{"retry": true, "circuitState": "half-open"})
	}
	return cb.grantProbeLocked(s), nil
}

func (cb *CircuitBreaker) grantProbeLocked(s *circuitSlot) uint64 {
	s.probeInFlight = true
	s.probeToken = cb.epoch.Add(1)<<1 | probePermit
	return s.probeToken
}

func (cb *CircuitBreaker) ReleaseProbe(key string) {
	if cb == nil || key == "" || cb.nonClosed.Load() == 0 {
		return
	}
	cb.mu.Lock()
	if s := cb.slots[key]; s != nil && s.probeInFlight {
		s.probeInFlight = false
	}
	cb.mu.Unlock()
}

// ReleaseProbeToken ends a call that neither proves nor disproves the
// target's health. It frees the half-open probe slot only when token is that
// probe's permit; token 0 falls back to ReleaseProbe.
func (cb *CircuitBreaker) ReleaseProbeToken(key string, token uint64) {
	if token == 0 {
		cb.ReleaseProbe(key)
		return
	}
	if cb == nil || key == "" || token&probePermit == 0 || cb.nonClosed.Load() == 0 {
		return
	}
	cb.mu.Lock()
	if s := cb.slots[key]; s != nil && s.probeInFlight && s.probeToken == token {
		s.probeInFlight = false
	}
	cb.mu.Unlock()
}

func (cb *CircuitBreaker) recountLocked() {
	open := int32(0)
	for _, s := range cb.slots {
		if s.state != CircuitClosed {
			open++
		}
	}
	cb.nonClosed.Store(open)
	cb.hasSlots.Store(len(cb.slots) > 0)
}

func (cb *CircuitBreaker) RecordSuccess(key string) {
	if cb == nil || key == "" || !cb.hasSlots.Load() {
		return
	}
	cb.mu.Lock()
	if _, ok := cb.slots[key]; ok {
		delete(cb.slots, key)
		cb.recountLocked()
	}
	cb.mu.Unlock()
}

// RecordSuccessToken records a healthy call. While the circuit is open or
// half-open only the current probe's success closes it; a call admitted
// before the circuit opened changes nothing. Token 0 falls back to
// RecordSuccess.
func (cb *CircuitBreaker) RecordSuccessToken(key string, token uint64) {
	if token == 0 {
		cb.RecordSuccess(key)
		return
	}
	if cb == nil || key == "" || !cb.hasSlots.Load() {
		return
	}
	cb.mu.Lock()
	defer cb.mu.Unlock()
	s := cb.slots[key]
	if s == nil {
		return
	}
	if s.state == CircuitClosed && tokenEpoch(token) < s.minEpoch {
		return
	}
	if s.state != CircuitClosed && (!s.probeInFlight || s.probeToken != token) {
		return
	}
	delete(cb.slots, key)
	cb.recountLocked()
}

func (cb *CircuitBreaker) RecordFailure(key string) {
	if cb == nil || key == "" {
		return
	}
	now := cb.now()
	cb.mu.Lock()
	defer cb.mu.Unlock()
	cb.recordFailureLocked(key, now, nil)
}

// RecordFailureToken records a failed call. A failure from a call admitted
// before the circuit last opened, or from anything but the current half-open
// probe, is ignored: it neither extends the open window nor ends the probe.
// Token 0 falls back to RecordFailure.
func (cb *CircuitBreaker) RecordFailureToken(key string, token uint64) {
	if token == 0 {
		cb.RecordFailure(key)
		return
	}
	if cb == nil || key == "" {
		return
	}
	now := cb.now()
	cb.mu.Lock()
	defer cb.mu.Unlock()
	cb.recordFailureLocked(key, now, &token)
}

// recordFailureLocked applies a failure. With a token it first drops outcomes
// that belong to an earlier state (see RecordFailureToken).
func (cb *CircuitBreaker) recordFailureLocked(key string, now time.Time, token *uint64) {
	if token != nil {
		if s := cb.slots[key]; s != nil {
			switch {
			case s.state == CircuitHalfOpen && (!s.probeInFlight || s.probeToken != *token):
				return
			case s.state == CircuitOpen:
				return
			case s.state == CircuitClosed && tokenEpoch(*token) < s.minEpoch:
				return
			}
		}
	}
	if len(cb.slots) >= maxCircuitSlots {
		cutoff := now.Add(-2 * cb.openWindow)
		for k, slot := range cb.slots {
			if slot.state == CircuitClosed && slot.lastFailure.Before(cutoff) {
				delete(cb.slots, k)
			}
		}
	}
	s := cb.slots[key]
	if s == nil {
		if len(cb.slots) >= maxCircuitSlots {
			cb.recountLocked()
			return
		}
		s = &circuitSlot{minEpoch: cb.epoch.Load()}
		cb.slots[key] = s
	}
	s.probeInFlight = false
	s.lastFailure = now
	if s.state == CircuitHalfOpen {
		cb.openLocked(key, s, now)
		return
	}
	s.failures++
	if s.failures >= cb.threshold {
		if s.state != CircuitOpen {
			cb.statsLocked(key).trips++
		}
		cb.openLocked(key, s, now)
		return
	}
	cb.recountLocked()
}

// openLocked moves s into the open state. nonClosed is published before the
// epoch advances (see AllowToken).
func (cb *CircuitBreaker) openLocked(key string, s *circuitSlot, now time.Time) {
	wasHalfOpen := s.state == CircuitHalfOpen
	s.state = CircuitOpen
	s.openedAt = now
	if wasHalfOpen {
		cb.statsLocked(key).trips++
	}
	cb.recountLocked()
	s.minEpoch = cb.epoch.Add(1)
}

func (cb *CircuitBreaker) Reset(key string) {
	cb.RecordSuccess(key)
}

// statsLocked returns key's counters, creating them while under the slot cap.
// Past the cap a throwaway is returned so new targets go uncounted rather
// than growing memory without bound.
func (cb *CircuitBreaker) statsLocked(key string) *circuitStats {
	st := cb.stats[key]
	if st == nil {
		st = &circuitStats{}
		if len(cb.stats) < maxCircuitSlots {
			cb.stats[key] = st
		}
	}
	return st
}

// Snapshot lists every target that currently has a circuit slot (a recorded
// failure not yet cleared by a success) or has ever been rejected or tripped,
// sorted by key. A target that never failed does not appear. It takes the
// lock and is meant for metric scrapes, not the request path.
func (cb *CircuitBreaker) Snapshot() []CircuitSnapshot {
	if cb == nil {
		return nil
	}
	cb.mu.Lock()
	byKey := make(map[string]*CircuitSnapshot, len(cb.slots)+len(cb.stats))
	get := func(k string) *CircuitSnapshot {
		snap := byKey[k]
		if snap == nil {
			snap = &CircuitSnapshot{Key: k}
			byKey[k] = snap
		}
		return snap
	}
	for k, s := range cb.slots {
		get(k).State = s.state
	}
	for k, st := range cb.stats {
		snap := get(k)
		snap.Rejections, snap.Trips = st.rejections, st.trips
	}
	cb.mu.Unlock()
	out := make([]CircuitSnapshot, 0, len(byKey))
	for _, snap := range byKey {
		out = append(out, *snap)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out
}
