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
	bucket := w.now().Unix() / max(winSecs, 1)
	if w.pgPool != nil && w.pgQuery != "" {
		var count int
		return count, w.pgPool.QueryRow(ctx, w.pgQuery, key, bucket).Scan(&count)
	}
	sh := &w.shards[counterShardIdx(key)]
	sh.mu.Lock()
	defer sh.mu.Unlock()
	b, ok := sh.buckets[key]
	if !ok || b.windowStart != bucket {
		b = windowBucket{windowStart: bucket, count: 1}
	} else {
		b.count++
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
	Limit     int
	Remaining int
	ResetUnix int64
}

type Limiter struct{ counter *WindowCounter }

func NewLimiter(pgPool *pgxpool.Pool) *Limiter {
	return &Limiter{counter: NewWindowCounter(pgPool, `INSERT INTO rate_limit_windows (scope_key, window_start, count) VALUES ($1, $2, 1) ON CONFLICT (scope_key, window_start) DO UPDATE SET count = rate_limit_windows.count + 1 RETURNING count`)}
}

func (l *Limiter) Allow(ctx context.Context, scopeKey string, limitPerMin int) error {
	_, err := l.AllowWithInfo(ctx, scopeKey, limitPerMin)
	return err
}

func (l *Limiter) AllowWithInfo(ctx context.Context, scopeKey string, limitPerMin int) (QuotaInfo, error) {
	if limitPerMin <= 0 {
		return QuotaInfo{}, nil
	}
	nowUnix := l.counter.now().UTC().Unix()
	resetUnix := ((nowUnix / 60) + 1) * 60
	count, err := l.counter.Increment(ctx, scopeKey, 60)
	if err != nil {
		return QuotaInfo{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Shared rate limit check failed: %v", err))
	}
	remaining := limitPerMin - count
	if remaining < 0 {
		remaining = 0
	}
	info := QuotaInfo{Limit: limitPerMin, Remaining: remaining, ResetUnix: resetUnix}
	if count > limitPerMin {
		return info, berr.New(berr.CodeRateLimited, fmt.Sprintf("Rate limit exceeded (%d/%d requests per minute)", count, limitPerMin), map[string]any{
			"retry": true, "limitPerMin": limitPerMin, "remaining": 0, "resetUnix": resetUnix,
		}).WithRemediation("backoff", "Reduce request rate and retry in the next minute window.", true)
	}
	return info, nil
}
