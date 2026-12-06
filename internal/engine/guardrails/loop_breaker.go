package guardrails

import (
	"context"
	"fmt"
	"sync"
	"time"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/jackc/pgx/v5/pgxpool"
)

// LoopBreaker detects repetitive identical agent invocations within a sliding/bucket window.
type LoopBreaker struct {
	pgPool    *pgxpool.Pool
	window    time.Duration
	threshold int
	now       func() time.Time

	mu      sync.Mutex
	buckets map[string]loopBucket
}

type loopBucket struct {
	windowStart int64
	count       int
}

func NewLoopBreaker(pgPool *pgxpool.Pool, window time.Duration, threshold int) *LoopBreaker {
	if window <= 0 {
		window = 30 * time.Second
	}
	if threshold <= 0 {
		threshold = 5
	}
	return &LoopBreaker{
		pgPool:    pgPool,
		window:    window,
		threshold: threshold,
		now:       func() time.Time { return time.Now().UTC() },
		buckets:   make(map[string]loopBucket),
	}
}

// Check increments the call counter for (consumerID, sessionID, apiID, paramHash)
// and rejects with 429 BASTION_LOOP_DETECTED once threshold is exceeded.
func (lb *LoopBreaker) Check(ctx context.Context, consumerID, sessionID, apiID, paramHash string) error {
	if sessionID == "" {
		return nil
	}
	hitKey := fmt.Sprintf("%s|%s|%s|%s", consumerID, sessionID, apiID, paramHash)
	winSecs := int64(lb.window.Seconds())
	if winSecs < 1 {
		winSecs = 1
	}
	bucket := lb.now().Unix() / winSecs

	var count int
	if lb.pgPool != nil {
		err := lb.pgPool.QueryRow(ctx, `
			INSERT INTO loop_breaker_hits (hit_key, window_start, count)
			VALUES ($1, $2, 1)
			ON CONFLICT (hit_key, window_start) DO UPDATE SET count = loop_breaker_hits.count + 1
			RETURNING count
		`, hitKey, bucket).Scan(&count)
		if err != nil {
			return nil // Fail open only on transient telemetry write; rate limiter guards traffic
		}
	} else {
		lb.mu.Lock()
		b, ok := lb.buckets[hitKey]
		if !ok || b.windowStart != bucket {
			b = loopBucket{windowStart: bucket, count: 1}
		} else {
			b.count++
		}
		lb.buckets[hitKey] = b
		count = b.count
		if len(lb.buckets) > 4096 {
			for k, v := range lb.buckets {
				if v.windowStart < bucket-1 {
					delete(lb.buckets, k)
				}
			}
		}
		lb.mu.Unlock()
	}

	if count > lb.threshold {
		return berr.New(
			berr.CodeLoopDetected,
			fmt.Sprintf("Repetitive identical calls detected for session %q on API %q (%d calls in %s)", sessionID, apiID, count, lb.window),
			map[string]any{"retry": false, "agentSessionId": sessionID, "count": count},
		).WithRemediation(
			"change_parameters_or_stop",
			"Do not repeat the identical tool call with identical arguments in a loop; inspect prior output or adjust parameters.",
			false,
		)
	}
	return nil
}
