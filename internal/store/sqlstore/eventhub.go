package sqlstore

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/andylaijianbo/bastionsql/internal/store"
)

type EventHub struct {
	mu      sync.RWMutex
	subs    map[chan store.DomainEvent]struct{}
	closed  bool
	closeCh chan struct{}
}

func NewEventHub() *EventHub {
	return &EventHub{subs: make(map[chan store.DomainEvent]struct{}), closeCh: make(chan struct{})}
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
	for ch := range h.subs {
		select {
		case ch <- ev:
		default:
		}
	}
}
func (h *EventHub) Subscribe(ctx context.Context) (<-chan store.DomainEvent, error) {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return nil, errors.New("event bus is closed")
	}
	ch := make(chan store.DomainEvent, 64)
	h.subs[ch] = struct{}{}
	closeCh := h.closeCh
	h.mu.Unlock()
	go func() {
		select {
		case <-ctx.Done():
		case <-closeCh:
		}
		h.mu.Lock()
		if _, ok := h.subs[ch]; ok {
			delete(h.subs, ch)
			close(ch)
		}
		h.mu.Unlock()
	}()
	return ch, nil
}
func (h *EventHub) Close() error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.closed {
		h.closed = true
		if h.closeCh != nil {
			close(h.closeCh)
		}
		for ch := range h.subs {
			delete(h.subs, ch)
			close(ch)
		}
	}
	return nil
}
