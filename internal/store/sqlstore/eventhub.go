package sqlstore

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// OverflowEventType is delivered when a subscriber's queue overflowed and
// earlier individual events were coalesced; receivers must treat it as a
// full cache invalidation rather than ignoring it.
const OverflowEventType = "eventbus.overflow"

const (
	subOutBuffer  = 64
	subQueueLimit = 1024
)

type EventHub struct {
	mu      sync.RWMutex
	subs    map[*eventSub]struct{}
	closed  bool
	closeCh chan struct{}
}

type eventSub struct {
	mu     sync.Mutex
	out    chan store.DomainEvent
	queue  []store.DomainEvent
	wake   chan struct{}
	stop   chan struct{}
	closed bool
}

func NewEventHub() *EventHub {
	return &EventHub{subs: make(map[*eventSub]struct{}), closeCh: make(chan struct{})}
}

func (h *EventHub) Publish(_ context.Context, ev store.DomainEvent) error { h.Dispatch(ev); return nil }

func (h *EventHub) Dispatch(ev store.DomainEvent) {
	if ev.EmittedAt.IsZero() {
		ev.EmittedAt = time.Now().UTC()
	}
	ev.EnsureID()
	h.mu.RLock()
	defer h.mu.RUnlock()
	if h.closed {
		return
	}
	for sub := range h.subs {
		sub.enqueue(ev)
	}
}

// enqueue never blocks the publisher and never silently drops a permission or
// route invalidation: a full queue collapses to an OverflowEventType marker
// followed by the newest event, which makes receivers invalidate everything.
func (s *eventSub) enqueue(ev store.DomainEvent) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.queue = append(s.queue, ev)
	if len(s.queue) > subQueueLimit {
		last := s.queue[len(s.queue)-1]
		marker := store.DomainEvent{Type: OverflowEventType, EmittedAt: ev.EmittedAt}
		s.queue = append(s.queue[:0], marker, last)
	}
	s.mu.Unlock()
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

func (s *eventSub) run() {
	defer close(s.out)
	for {
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			return
		}
		if len(s.queue) > 0 {
			ev := s.queue[0]
			s.queue[0] = store.DomainEvent{}
			s.queue = s.queue[1:]
			if len(s.queue) == 0 {
				s.queue = nil
			}
			s.mu.Unlock()
			select {
			case s.out <- ev:
			case <-s.stop:
				s.mu.Lock()
				s.closed = true
				s.mu.Unlock()
				return
			}
			continue
		}
		s.mu.Unlock()
		select {
		case <-s.wake:
		case <-s.stop:
			s.mu.Lock()
			s.closed = true
			s.mu.Unlock()
			return
		}
	}
}

func (s *eventSub) close() {
	s.mu.Lock()
	if !s.closed {
		s.closed = true
		s.queue = nil
		close(s.stop)
	}
	s.mu.Unlock()
}

func (h *EventHub) Subscribe(ctx context.Context) (<-chan store.DomainEvent, error) {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return nil, errors.New("event bus is closed")
	}
	sub := &eventSub{
		out:  make(chan store.DomainEvent, subOutBuffer),
		wake: make(chan struct{}, 1),
		stop: make(chan struct{}),
	}
	h.subs[sub] = struct{}{}
	closeCh := h.closeCh
	h.mu.Unlock()
	go sub.run()
	go func() {
		select {
		case <-ctx.Done():
		case <-closeCh:
		}
		h.mu.Lock()
		if _, ok := h.subs[sub]; ok {
			delete(h.subs, sub)
		}
		h.mu.Unlock()
		sub.close()
	}()
	return sub.out, nil
}

func (h *EventHub) Close() error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.closed {
		h.closed = true
		if h.closeCh != nil {
			close(h.closeCh)
		}
		for sub := range h.subs {
			delete(h.subs, sub)
			sub.close()
		}
	}
	return nil
}
