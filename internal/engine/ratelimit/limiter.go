package ratelimit

import (
	"context"
	"fmt"
	"sync"
	"time"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Limiter enforces per-minute binding rate limits and auth-failure throttling,
// backed by PostgreSQL rate_limit_windows when clustered or memory in single-node mode.
type Limiter struct {
	pgPool *pgxpool.Pool
	now    func() time.Time

	mu      sync.Mutex
	buckets map[string]windowBucket
}

type windowBucket struct {
	windowStart int64
	count       int
}

func NewLimiter(pgPool *pgxpool.Pool) *Limiter {
	return &Limiter{
		pgPool:  pgPool,
		now:     func() time.Time { return time.Now().UTC() },
		buckets: make(map[string]windowBucket),
	}
}

// Allow checks and increments a 60-second sliding/fixed window counter for scopeKey.
func (l *Limiter) Allow(ctx context.Context, scopeKey string, limitPerMin int) error {
	if limitPerMin <= 0 {
		return nil
	}
	minuteBucket := l.now().Unix() / 60

	var count int
	if l.pgPool != nil {
		err := l.pgPool.QueryRow(ctx, `
			INSERT INTO rate_limit_windows (scope_key, window_start, count)
			VALUES ($1, $2, 1)
			ON CONFLICT (scope_key, window_start) DO UPDATE SET count = rate_limit_windows.count + 1
			RETURNING count
		`, scopeKey, minuteBucket).Scan(&count)
		if err != nil {
			return berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Shared rate limit check failed: %v", err))
		}
	} else {
		l.mu.Lock()
		b, ok := l.buckets[scopeKey]
		if !ok || b.windowStart != minuteBucket {
			b = windowBucket{windowStart: minuteBucket, count: 1}
		} else {
			b.count++
		}
		l.buckets[scopeKey] = b
		count = b.count
		if len(l.buckets) > 4096 {
			for k, v := range l.buckets {
				if v.windowStart < minuteBucket-1 {
					delete(l.buckets, k)
				}
			}
		}
		l.mu.Unlock()
	}

	if count > limitPerMin {
		return berr.New(
			berr.CodeRateLimited,
			fmt.Sprintf("Rate limit exceeded (%d/%d requests per minute)", count, limitPerMin),
			map[string]any{"retry": true, "limitPerMin": limitPerMin},
		).WithRemediation("backoff", "Reduce request rate and retry in the next minute window.", true)
	}
	return nil
}
