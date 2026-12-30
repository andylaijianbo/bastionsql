package sqlstore_test

import (
	"context"
	"strconv"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlstore"
)

func TestEventHubOverflowSignalsExplicitInvalidationInsteadOfSilentLoss(t *testing.T) {
	h := sqlstore.NewEventHub()
	defer func() { _ = h.Close() }()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := h.Subscribe(ctx)
	if err != nil {
		t.Fatal(err)
	}

	// Distinct event types/ids so a loss of the trailing revocation event is
	// distinguishable from queue capacity: publish 400 uniquely typed events.
	for i := 0; i < 5000; i++ {
		_ = h.Publish(ctx, store.DomainEvent{Type: "revoke." + strconv.Itoa(i)})
	}
	// The very last event is a permission revocation that MUST take effect.
	_ = h.Publish(ctx, store.DomainEvent{Type: "consumer.disabled"})

	gotOverflow := false
	gotLastOrAfterOverflow := false

	deadline := time.After(1 * time.Second)
drain:
	for {
		select {
		case ev, ok := <-ch:
			if !ok {
				t.Fatal("subscription channel closed on overflow")
			}
			if ev.Type == sqlstore.OverflowEventType {
				gotOverflow = true
			} else if gotOverflow {
				if ev.Type == "consumer.disabled" {
					gotLastOrAfterOverflow = true
				}
			} else if ev.Type == "revoke.399" || ev.Type == "consumer.disabled" {
			}
		case <-time.After(100 * time.Millisecond):
			break drain
		case <-deadline:
			break drain
		}
	}
	if !gotOverflow {
		t.Fatalf("expected explicit eventbus.overflow marker on buffer overflow so caches do not stay stale on silently dropped revocations (last=%v)", gotLastOrAfterOverflow)
	}
	// And subsequent publishes must still be delivered (channel not closed).
	_ = h.Publish(ctx, store.DomainEvent{Type: "binding.updated.after"})
	deadline = time.After(500 * time.Millisecond)
	for {
		select {
		case ev := <-ch:
			if ev.Type == "binding.updated.after" {
				return
			}
		case <-deadline:
			t.Fatal("subscriber stopped receiving events after overflow")
		}
	}
}
