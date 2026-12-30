package guardrails

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine/ratelimit"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/jackc/pgx/v5/pgxpool"
)

type LoopBreaker struct {
	counter   *ratelimit.WindowCounter
	window    time.Duration
	threshold int
}

func NewLoopBreaker(pgPool *pgxpool.Pool, window time.Duration, threshold int) *LoopBreaker {
	if window <= 0 {
		window = 30 * time.Second
	}
	if threshold <= 0 {
		threshold = 5
	}
	return &LoopBreaker{
		counter: ratelimit.NewWindowCounter(pgPool, `INSERT INTO loop_breaker_hits (hit_key, window_start, count, expires_at) VALUES ($1, $2, $3, to_timestamp($4)) ON CONFLICT (hit_key, window_start) DO UPDATE SET count = loop_breaker_hits.count + $3 RETURNING count`),
		window:  window, threshold: threshold,
	}
}

func (lb *LoopBreaker) Check(ctx context.Context, consumerID, sessionID, apiID, paramHash string) error {
	if sessionID == "" {
		return nil
	}
	count, err := lb.counter.Increment(ctx, fmt.Sprintf("%s|%s|%s|%s", consumerID, sessionID, apiID, paramHash), int64(lb.window.Seconds()))
	if err != nil {
		slog.Warn("loop breaker counter failed", "error", err, "apiId", apiID, "consumerId", consumerID)
		return nil
	}
	if count <= lb.threshold {
		return nil
	}
	return berr.New(berr.CodeLoopDetected, fmt.Sprintf("Repetitive identical calls detected for session %q on API %q (%d calls in %s)", sessionID, apiID, count, lb.window),
		map[string]any{"retry": false, "agentSessionId": sessionID, "count": count}).
		WithRemediation("change_parameters_or_stop", "Do not repeat the identical tool call with identical arguments in a loop; inspect prior output or adjust parameters.", false)
}
