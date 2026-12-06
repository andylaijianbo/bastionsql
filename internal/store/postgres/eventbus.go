package postgres

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/jackc/pgx/v5/pgxpool"
)

const NotifyChannel = "bastion_changes"

// NotifyEventBus implements store.EventBus via PostgreSQL LISTEN/NOTIFY.
type NotifyEventBus struct {
	pool   *pgxpool.Pool
	mu     sync.RWMutex
	subs   map[chan store.DomainEvent]struct{}
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

// NewNotifyEventBus launches a background listener on NotifyChannel using pool.
func NewNotifyEventBus(ctx context.Context, pool *pgxpool.Pool) *NotifyEventBus {
	runCtx, cancel := context.WithCancel(ctx)
	b := &NotifyEventBus{
		pool:   pool,
		subs:   make(map[chan store.DomainEvent]struct{}),
		cancel: cancel,
	}
	b.wg.Add(1)
	go b.listenLoop(runCtx)
	return b
}

func (b *NotifyEventBus) listenLoop(ctx context.Context) {
	defer b.wg.Done()
	for {
		if ctx.Err() != nil {
			return
		}
		conn, err := b.pool.Acquire(ctx)
		if err != nil {
			select {
			case <-ctx.Done():
				return
			case <-time.After(300 * time.Millisecond):
				continue
			}
		}

		_, err = conn.Exec(ctx, "LISTEN "+NotifyChannel)
		if err != nil {
			conn.Release()
			select {
			case <-ctx.Done():
				return
			case <-time.After(300 * time.Millisecond):
				continue
			}
		}

		for {
			notif, err := conn.Conn().WaitForNotification(ctx)
			if err != nil {
				break
			}
			var ev store.DomainEvent
			if err := json.Unmarshal([]byte(notif.Payload), &ev); err != nil {
				continue
			}
			b.dispatch(ev)
		}
		conn.Release()
	}
}

func (b *NotifyEventBus) dispatch(ev store.DomainEvent) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	for ch := range b.subs {
		select {
		case ch <- ev:
		default:
		}
	}
}

func (b *NotifyEventBus) Publish(ctx context.Context, ev store.DomainEvent) error {
	if ev.EmittedAt.IsZero() {
		ev.EmittedAt = time.Now().UTC()
	}
	raw, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	_, err = b.pool.Exec(ctx, "SELECT pg_notify($1, $2)", NotifyChannel, string(raw))
	return err
}

func (b *NotifyEventBus) Subscribe(ctx context.Context) (<-chan store.DomainEvent, error) {
	ch := make(chan store.DomainEvent, 64)
	b.mu.Lock()
	b.subs[ch] = struct{}{}
	b.mu.Unlock()

	go func() {
		<-ctx.Done()
		b.mu.Lock()
		delete(b.subs, ch)
		close(ch)
		b.mu.Unlock()
	}()
	return ch, nil
}

func (b *NotifyEventBus) Close() error {
	b.cancel()
	b.wg.Wait()
	b.mu.Lock()
	defer b.mu.Unlock()
	for ch := range b.subs {
		delete(b.subs, ch)
		close(ch)
	}
	return nil
}
