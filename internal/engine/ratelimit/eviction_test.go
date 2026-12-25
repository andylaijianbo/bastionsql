package ratelimit

import (
	"context"
	"fmt"
	"testing"
	"time"
)

func TestWindowCounterEvictionPreservesLongWindows(t *testing.T) {
	now := time.Unix(1_760_000_000, 0).UTC()
	wc := NewWindowCounter(nil, "")
	wc.now = func() time.Time { return now }

	ctx := context.Background()
	dayKey := "quota:day:long-lived"
	monthKey := "quota:month:long-lived"
	if _, err := wc.Add(ctx, dayKey, 86_400, 7); err != nil {
		t.Fatalf("add day: %v", err)
	}
	if _, err := wc.Add(ctx, monthKey, 2_592_000, 42); err != nil {
		t.Fatalf("add month: %v", err)
	}
	// Overflow the shard containing dayKey/monthKey with minute buckets.
	for i := 0; i < maxInMemoryBuckets+512; i++ {
		if _, err := wc.Add(ctx, fmt.Sprintf("min:%d", i), 60, 1); err != nil {
			t.Fatalf("add min %d: %v", i, err)
		}
	}
	// Advance 2 minutes so minute buckets expire while day/month stay active.
	now = now.Add(2 * time.Minute)
	if _, err := wc.Add(ctx, "min:trigger", 60, 1); err != nil {
		t.Fatalf("add trigger: %v", err)
	}
	if got, _ := wc.Get(ctx, dayKey, 86_400); got != 7 {
		t.Fatalf("day quota wiped by minute eviction: got %d, want 7", got)
	}
	if got, _ := wc.Get(ctx, monthKey, 2_592_000); got != 42 {
		t.Fatalf("month quota wiped by minute eviction: got %d, want 42", got)
	}
}
