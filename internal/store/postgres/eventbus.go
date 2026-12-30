package postgres

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlstore"
	"github.com/jackc/pgx/v5/pgxpool"
)

const NotifyChannel = "bastion_changes"

type NotifyEventBus struct {
	*sqlstore.EventHub
	pool    *pgxpool.Pool
	channel string
	cancel  context.CancelFunc
	wg      sync.WaitGroup
}

func NewNotifyEventBus(_ context.Context, pool *pgxpool.Pool, schema ...string) *NotifyEventBus {
	chName := NotifyChannel
	if len(schema) > 0 && validSchemaRe.MatchString(schema[0]) {
		if chName = NotifyChannel + "_" + schema[0]; len(chName) > 63 {
			chName = chName[:63]
		}
	}
	runCtx, cancel := context.WithCancel(context.Background())
	b := &NotifyEventBus{EventHub: sqlstore.NewEventHub(), pool: pool, channel: chName, cancel: cancel}
	b.wg.Add(1)
	go b.listenLoop(runCtx)
	return b
}

func (b *NotifyEventBus) listenLoop(ctx context.Context) {
	defer b.wg.Done()
	reconnected := false
	for ctx.Err() == nil {
		conn, err := b.pool.Acquire(ctx)
		if err != nil {
			select {
			case <-ctx.Done():
				return
			case <-time.After(300 * time.Millisecond):
				continue
			}
		}
		if _, err = conn.Exec(ctx, fmt.Sprintf(`LISTEN "%s"`, b.channel)); err != nil {
			conn.Release()
			select {
			case <-ctx.Done():
				return
			case <-time.After(300 * time.Millisecond):
				continue
			}
		}
		if reconnected {
			b.Dispatch(store.DomainEvent{Type: "snapshot.imported"})
		}
		reconnected = true
		for {
			notif, err := conn.Conn().WaitForNotification(ctx)
			if err != nil {
				break
			}
			var ev store.DomainEvent
			if json.Unmarshal([]byte(notif.Payload), &ev) == nil {
				b.Dispatch(ev)
			}
		}
		if ctx.Err() == nil {
			unlistenCtx, unlistenCancel := context.WithTimeout(context.Background(), 2*time.Second)
			_, _ = conn.Exec(unlistenCtx, fmt.Sprintf(`UNLISTEN "%s"`, b.channel))
			unlistenCancel()
		}
		conn.Release()
	}
}

func (b *NotifyEventBus) Publish(ctx context.Context, ev store.DomainEvent) error {
	if ev.EmittedAt.IsZero() {
		ev.EmittedAt = time.Now().UTC()
	}
	ev.EnsureID()
	raw, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	_, err = b.pool.Exec(ctx, "SELECT pg_notify($1, $2)", b.channel, string(raw))
	return err
}

func (b *NotifyEventBus) Close() error { b.cancel(); b.wg.Wait(); return b.EventHub.Close() }
