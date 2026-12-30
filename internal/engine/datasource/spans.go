package datasource

import (
	"context"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
)

// startCallSpan opens the datasource.call span for one ExecuteReadOnly or
// ExecuteWrite call. The returned finish records the dialect (resolved by the
// call itself, so it is read from the cache afterwards), the row count and the
// error code. It never records SQL text or bound values.
func (r *Registry) startCallSpan(ctx context.Context, dsID, operation string) (context.Context, func(QueryResult, error)) {
	if !observability.Tracing(ctx) {
		return ctx, func(QueryResult, error) {}
	}
	ctx, end := observability.StartSpan(ctx, "datasource.call", map[string]any{
		"bastion.datasource.id": dsID,
		"bastion.db.operation":  operation,
	})
	return ctx, func(res QueryResult, err error) {
		extra := map[string]any{}
		if dialect := r.cachedDialect(dsID); dialect != "" {
			extra["db.system"] = dialect
		}
		if err == nil {
			extra["db.row_count"] = res.RowCount
		}
		end.Finish(err, extra)
	}
}

func (r *Registry) cachedDialect(dsID string) string {
	r.dsMu.RLock()
	defer r.dsMu.RUnlock()
	return r.dsCache[dsID].dialect
}

// CircuitSnapshots reports the SQL datasource circuit breaker per datasource
// ID; see guardrails.CircuitBreaker.Snapshot.
func (r *Registry) CircuitSnapshots() []guardrails.CircuitSnapshot {
	return r.cb.Snapshot()
}
