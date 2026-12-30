package guardrails

import (
	"fmt"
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
			return berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Circuit breaker open for target %q", key), map[string]any{"retry": true, "circuitState": "open"}).
				WithRemediation("wait_recovery", "Downstream target experienced repeated failures; retry after cooldown.", true)
		}
		s.state = CircuitHalfOpen
		s.probeInFlight = true
		return nil
	}
	// Half-open: allow only one concurrent probe to avoid thundering herd on recovering target.
	if s.probeInFlight {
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
		cb.recountLocked()
		return
	}
	s.failures++
	if s.failures >= cb.threshold {
		s.state = CircuitOpen
		s.openedAt = now
	}
	cb.recountLocked()
}

func (cb *CircuitBreaker) Reset(key string) {
	cb.RecordSuccess(key)
}
