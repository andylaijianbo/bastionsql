package ratelimit

import (
	"context"
	"strconv"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
)

func TestRedisCounterSharesWindowAcrossClients(t *testing.T) {
	mr := miniredis.RunT(t)
	ctx := context.Background()
	a, err := NewRedisCounter("redis://" + mr.Addr())
	if err != nil {
		t.Fatalf("NewRedisCounter(a): %v", err)
	}
	defer func() { _ = a.Close() }()
	b, err := NewRedisCounter("redis://" + mr.Addr())
	if err != nil {
		t.Fatalf("NewRedisCounter(b): %v", err)
	}
	defer func() { _ = b.Close() }()

	for i := 1; i <= 3; i++ {
		n, err := a.Increment(ctx, "consumer:api", 60)
		if err != nil || n != i {
			t.Fatalf("client a increment %d: n=%d err=%v", i, n, err)
		}
	}
	n, err := b.Increment(ctx, "consumer:api", 60)
	if err != nil || n != 4 {
		t.Fatalf("client b should see shared count 4, got n=%d err=%v", n, err)
	}
}

func TestRedisCounterWindowRollsOver(t *testing.T) {
	mr := miniredis.RunT(t)
	ctx := context.Background()
	c, err := NewRedisCounter("redis://" + mr.Addr())
	if err != nil {
		t.Fatalf("NewRedisCounter: %v", err)
	}
	defer func() { _ = c.Close() }()

	fixed := time.Date(2026, 12, 8, 12, 0, 5, 0, time.UTC)
	c.now = func() time.Time { return fixed }
	if n, err := c.Increment(ctx, "key", 60); err != nil || n != 1 {
		t.Fatalf("first increment: n=%d err=%v", n, err)
	}
	if n, err := c.Increment(ctx, "key", 60); err != nil || n != 2 {
		t.Fatalf("second increment: n=%d err=%v", n, err)
	}
	c.now = func() time.Time { return fixed.Add(time.Minute) }
	if n, err := c.Increment(ctx, "key", 60); err != nil || n != 1 {
		t.Fatalf("new window should reset: n=%d err=%v", n, err)
	}
	windowKey := c.prefix + "key:" + strconv.FormatInt(fixed.Unix()/60, 10)
	if !mr.Exists(windowKey) {
		t.Fatalf("expected window key %q to exist before expiry", windowKey)
	}
	mr.FastForward(2 * time.Minute)
	if mr.Exists(windowKey) {
		t.Fatalf("expected rate-limit window key to expire")
	}
}

func TestLimiterWithRedisCounterEnforcesQuota(t *testing.T) {
	mr := miniredis.RunT(t)
	c, err := NewRedisCounter("redis://" + mr.Addr())
	if err != nil {
		t.Fatalf("NewRedisCounter: %v", err)
	}
	defer func() { _ = c.Close() }()
	c.now = func() time.Time { return time.Date(2026, 12, 8, 12, 0, 5, 0, time.UTC) }
	lim := NewLimiterWithCounter(c)
	ctx := context.Background()
	for i := 0; i < 2; i++ {
		if err := lim.Allow(ctx, "scope", 2); err != nil {
			t.Fatalf("request %d should be allowed: %v", i+1, err)
		}
	}
	if err := lim.Allow(ctx, "scope", 2); err == nil {
		t.Fatalf("third request should be rate limited")
	}
}
