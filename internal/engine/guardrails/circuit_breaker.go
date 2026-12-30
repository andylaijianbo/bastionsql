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
}

// CircuitBreaker protects downstream databases and HTTP upstreams against cascading failures.
type CircuitBreaker struct {
	threshold  int
	openWindow time.Duration
	now        func() time.Time
	// nonClosed counts only CircuitOpen/CircuitHalfOpen targets so a single
	// transient failure never disables the lock-free Allow fast path.
	nonClosed atomic.Int32
	hasSlots  atomic.Bool
	mu        sync.Mutex
	slots     map[string]*circuitSlot
	stats     map[string]*circuitStats
}

func NewCircuitBreaker(threshold int, openWindow time.Duration) *CircuitBreaker {
	if threshold <= 0 {
		threshold = 5
	}
	if openWindow <= 0 {
		openWindow = 15 * time.Second
	}
	return &CircuitBreaker{
		threshold:  threshold,
		openWindow: openWindow,
		now:        func() time.Time { return time.Now().UTC() },
		slots:      make(map[string]*circuitSlot),
		stats:      make(map[string]*circuitStats),
	}
}

func (cb *CircuitBreaker) Allow(key string) error {
	if cb == nil || key == "" || cb.nonClosed.Load() == 0 {
		return nil
	}
	now := cb.now()
	cb.mu.Lock()
	defer cb.mu.Unlock()
	s := cb.slots[key]
	if s == nil || s.state == CircuitClosed {
		return nil
	}
	if s.state == CircuitOpen {
		if now.Sub(s.openedAt) < cb.openWindow {
			cb.statsLocked(key).rejections++
			return berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Circuit breaker open for target %q", key), map[string]any{"retry": true, "circuitState": "open"}).
				WithRemediation("wait_recovery", "Downstream target experienced repeated failures; retry after cooldown.", true)
		}
		s.state = CircuitHalfOpen
		s.probeInFlight = true
		return nil
	}
	// Half-open: allow only one concurrent probe to avoid thundering herd on recovering target.
	if s.probeInFlight {
		cb.statsLocked(key).rejections++
		return berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Circuit breaker half-open probe in flight for %q", key), map[string]any{"retry": true, "circuitState": "half-open"})
	}
	s.probeInFlight = true
	return nil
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

func (cb *CircuitBreaker) RecordFailure(key string) {
	if cb == nil || key == "" {
		return
	}
	now := cb.now()
	cb.mu.Lock()
	defer cb.mu.Unlock()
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
		s = &circuitSlot{}
		cb.slots[key] = s
	}
	s.probeInFlight = false
	s.lastFailure = now
	if s.state == CircuitHalfOpen {
		s.state = CircuitOpen
		s.openedAt = now
		cb.statsLocked(key).trips++
		cb.recountLocked()
		return
	}
	s.failures++
	if s.failures >= cb.threshold {
		if s.state != CircuitOpen {
			cb.statsLocked(key).trips++
		}
		s.state = CircuitOpen
		s.openedAt = now
	}
	cb.recountLocked()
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
