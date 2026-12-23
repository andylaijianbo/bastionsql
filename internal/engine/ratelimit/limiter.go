package ratelimit

import (
	"context"
	"fmt"
	"sync"
	"time"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	maxInMemoryBuckets = 4096
	counterShards      = 32
	perShardBuckets    = maxInMemoryBuckets / counterShards
)

type windowBucket struct {
	windowStart int64
	count       int
}
type counterShard struct {
	mu      sync.Mutex
	buckets map[string]windowBucket
}
type WindowCounter struct {
	pgPool  *pgxpool.Pool
	pgQuery string
	now     func() time.Time
	shards  [counterShards]counterShard
}

func NewWindowCounter(pgPool *pgxpool.Pool, pgQuery string) *WindowCounter {
	wc := &WindowCounter{pgPool: pgPool, pgQuery: pgQuery, now: func() time.Time { return time.Now().UTC() }}
	for i := range wc.shards {
		wc.shards[i].buckets = make(map[string]windowBucket, 32)
	}
	return wc
}

func counterShardIdx(key string) int {
	var h uint32 = 2166136261
	for i := 0; i < min(len(key), 64); i++ {
		h = (h ^ uint32(key[i])) * 16777619
	}
	return int(h & (counterShards - 1))
}

func (w *WindowCounter) Increment(ctx context.Context, key string, winSecs int64) (int, error) {
	return w.Add(ctx, key, winSecs, 1)
}

func (w *WindowCounter) Add(ctx context.Context, key string, winSecs int64, delta int) (int, error) {
	if delta < 0 {
		delta = 0
	}
	bucket := w.now().Unix() / max(winSecs, 1)
	if w.pgPool != nil && w.pgQuery != "" {
		var count int
		return count, w.pgPool.QueryRow(ctx, w.pgQuery, key, bucket, delta).Scan(&count)
	}
	sh := &w.shards[counterShardIdx(key)]
	sh.mu.Lock()
	defer sh.mu.Unlock()
	b, ok := sh.buckets[key]
	if !ok || b.windowStart != bucket {
		b = windowBucket{windowStart: bucket, count: delta}
	} else {
		b.count += delta
	}
	sh.buckets[key] = b
	if len(sh.buckets) > perShardBuckets {
		for k, v := range sh.buckets {
			if v.windowStart < bucket {
				delete(sh.buckets, k)
			}
		}
		for k := range sh.buckets {
			if len(sh.buckets) <= perShardBuckets/2 {
				break
			}
			if k != key {
				delete(sh.buckets, k)
			}
		}
	}
	return b.count, nil
}

type QuotaInfo struct {
	Limit         int
	Remaining     int
	ResetUnix     int64
	Window        string
	RetryAfterSec int
}

// Counter is the shared request counter behind the rate limiter. Implementations
// exist for PostgreSQL (multi-replica), Redis, and single-process memory.
type Counter interface {
	Increment(ctx context.Context, key string, winSecs int64) (int, error)
	Add(ctx context.Context, key string, winSecs int64, delta int) (int, error)
	Now() time.Time
}

func (w *WindowCounter) Now() time.Time { return w.now() }

type Limiter struct{ counter Counter }

func NewLimiter(pgPool *pgxpool.Pool) *Limiter {
	return NewLimiterWithCounter(NewWindowCounter(pgPool, `INSERT INTO rate_limit_windows (scope_key, window_start, count) VALUES ($1, $2, $3) ON CONFLICT (scope_key, window_start) DO UPDATE SET count = rate_limit_windows.count + $3 RETURNING count`))
}

func NewLimiterWithCounter(c Counter) *Limiter { return &Limiter{counter: c} }

// Close releases backend resources such as Redis connections.
func (l *Limiter) Close() error {
	if l == nil {
		return nil
	}
	if closer, ok := l.counter.(interface{ Close() error }); ok {
		return closer.Close()
	}
	return nil
}

func (l *Limiter) Allow(ctx context.Context, scopeKey string, limitPerMin int) error {
	_, err := l.AllowWithInfo(ctx, scopeKey, limitPerMin)
	return err
}

func (l *Limiter) AllowWithInfo(ctx context.Context, scopeKey string, limitPerMin int) (QuotaInfo, error) {
	return l.allowWindow(ctx, scopeKey, limitPerMin, 60, "minute")
}

// AllowWithWindows enforces the per-minute, per-day and per-month request
// quotas for one binding. The returned QuotaInfo always describes the minute
// window, which is what X-RateLimit-* headers report.
func (l *Limiter) AllowWithWindows(ctx context.Context, scopeKey string, perMin, perDay, perMonth int) (QuotaInfo, error) {
	info, err := l.allowWindow(ctx, scopeKey, perMin, 60, "minute")
	if err != nil {
		return info, err
	}
	if _, err := l.allowWindow(ctx, scopeKey+":day", perDay, 86_400, "day"); err != nil {
		return info, err
	}
	if _, err := l.allowWindow(ctx, scopeKey+":month", perMonth, 2_592_000, "month"); err != nil {
		return info, err
	}
	return info, nil
}

func (l *Limiter) allowWindow(ctx context.Context, key string, limit int, winSecs int64, window string) (QuotaInfo, error) {
	if limit <= 0 {
		return QuotaInfo{}, nil
	}
	nowUnix := l.counter.Now().UTC().Unix()
	resetUnix := ((nowUnix / winSecs) + 1) * winSecs
	count, err := l.counter.Add(ctx, key, winSecs, 1)
	if err != nil {
		return QuotaInfo{}, berr.Internal(berr.CodeExecutionFailed, "Shared rate limit check failed", err)
	}
	remaining := limit - count
	if remaining < 0 {
		remaining = 0
	}
	retryAfter := int(resetUnix - nowUnix)
	if retryAfter < 1 {
		retryAfter = 1
	}
	info := QuotaInfo{Limit: limit, Remaining: remaining, ResetUnix: resetUnix, Window: window, RetryAfterSec: retryAfter}
	details := map[string]any{
		"retry": true, "limit": limit, "remaining": 0, "resetUnix": resetUnix,
		"window": window, "retryAfterSec": retryAfter,
	}
	if window == "minute" {
		details["limitPerMin"] = limit
	}
	if count > limit {
		return info, berr.New(berr.CodeRateLimited, fmt.Sprintf("Rate limit exceeded (%d/%d requests per %s)", count, limit, window), details).
			WithRemediation("backoff", "Reduce request rate and retry when the "+window+" window resets.", true)
	}
	return info, nil
}

// CheckBudgets adds this call's rows and response bytes to the binding's
// daily/monthly budgets and rejects the call after it has consumed its share.
func (l *Limiter) CheckBudgets(ctx context.Context, bindingID string, rows, bytes int64, rowDaily, rowMonthly, byteDaily int64) error {
	if bindingID == "" {
		return nil
	}
	for _, b := range []struct {
		key    string
		win    int64
		delta  int64
		limit  int64
		window string
		unit   string
	}{
		{"rows", 86_400, rows, rowDaily, "day", "rows"},
		{"rows", 2_592_000, rows, rowMonthly, "month", "rows"},
		{"bytes", 86_400, bytes, byteDaily, "day", "bytes"},
	} {
		if b.limit <= 0 || b.delta <= 0 {
			continue
		}
		used, err := l.counter.Add(ctx, "budget:"+bindingID+":"+b.window+":"+b.key, b.win, int(b.delta))
		if err != nil {
			return berr.Internal(berr.CodeExecutionFailed, "Quota budget check failed", err)
		}
		u := int64(used)
		if u > b.limit {
			now := l.counter.Now().UTC().Unix()
			reset := ((now / b.win) + 1) * b.win
			return berr.New(berr.CodeRateLimited, fmt.Sprintf("%s %s budget exceeded (%d/%d)", b.window, b.unit, u, b.limit), map[string]any{
				"retry": true, "window": b.window, "budget": b.unit, "used": u, "limit": b.limit,
				"resetUnix": reset, "retryAfterSec": int(max(reset-now, 1)),
			}).WithRemediation("backoff", "Wait for the "+b.window+" budget to reset or ask an administrator for a larger quota.", true)
		}
	}
	return nil
}
