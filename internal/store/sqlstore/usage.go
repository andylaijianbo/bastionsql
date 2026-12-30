package sqlstore

import (
	"context"
	"database/sql"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// ConsumerUsage aggregates invocation traffic per consumer for a reporting
// window. Authoring and smoke calls are excluded so the numbers match real
// consumer traffic. An empty env includes every environment.
func (s *Store) ConsumerUsage(ctx context.Context, start, end time.Time, env string) ([]store.ConsumerUsageRow, error) {
	return s.consumerUsage(ctx, start, end, env, true)
}

// ConsumerUsageSummary returns aggregate consumer usage without the denials or
// channels breakdown queries (used by anomaly detection).
func (s *Store) ConsumerUsageSummary(ctx context.Context, start, end time.Time, env string) ([]store.ConsumerUsageRow, error) {
	return s.consumerUsage(ctx, start, end, env, false)
}

func (s *Store) consumerUsage(ctx context.Context, start, end time.Time, env string, includeBreakdowns bool) ([]store.ConsumerUsageRow, error) {
	where := "created_at>=? AND created_at<? AND " + sqlExcludeAuthoringChannels + " AND " + sqlExcludeSmokeChannels +
		" AND (consumer_id IS NULL OR consumer_id<>?)"
	args := []any{s.timeArg(start), s.timeArg(end), store.AcceptanceRunnerConsumerID}
	if env != "" {
		where += " AND environment=?"
		args = append(args, env)
	}
	const cid = `COALESCE(NULLIF(consumer_id,''),'anonymous')`
	q := `WITH sample AS (SELECT ` + cid + ` AS cid, channel, outcome, error_code, duration_ms, row_count, response_bytes, agent_session_id, created_at FROM invocations WHERE ` + where + `),
ranked AS (SELECT *, ROW_NUMBER() OVER(PARTITION BY cid ORDER BY duration_ms) AS ix, COUNT(*) OVER(PARTITION BY cid) AS n FROM sample)
SELECT cid, COUNT(*),
 COALESCE(SUM(CASE WHEN outcome='` + store.OutcomeAllow + `' THEN 1 ELSE 0 END),0),
 COALESCE(SUM(CASE WHEN outcome='` + store.OutcomeDenied + `' THEN 1 ELSE 0 END),0),
 COALESCE(SUM(CASE WHEN outcome NOT IN ('` + store.OutcomeAllow + `','` + store.OutcomeDenied + `') THEN 1 ELSE 0 END),0),
 COALESCE(SUM(row_count),0), COALESCE(SUM(response_bytes),0),
 MAX(CASE WHEN ix=(95*n+99)/100 THEN duration_ms END),
 COALESCE(SUM(CASE WHEN agent_session_id<>'' THEN 1 ELSE 0 END),0),
 MAX(created_at)
FROM ranked GROUP BY cid ORDER BY COUNT(*) DESC, cid ASC`
	rows, err := s.ro().QueryContext(ctx, s.q(q), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	byID := map[string]*store.ConsumerUsageRow{}
	order := []string{}
	for rows.Next() {
		var r store.ConsumerUsageRow
		var p95 sql.NullInt64
		var lastSeen flexTime
		if err := rows.Scan(&r.ConsumerID, &r.Requests, &r.Allowed, &r.Denied, &r.Errors, &r.Rows, &r.Bytes, &p95, &r.AgentCalls, &lastSeen); err != nil {
			return nil, err
		}
		if lastSeen.Valid {
			t := lastSeen.T
			r.LastSeen = &t
		}
		if p95.Valid {
			ms := int(p95.Int64)
			r.P95Ms = &ms
		}
		if r.Requests > 0 {
			r.ErrorRate = float64(r.Requests-r.Allowed) / float64(r.Requests)
		}
		r.Denials = map[string]int64{}
		r.Channels = map[string]int64{}
		byID[r.ConsumerID] = &r
		order = append(order, r.ConsumerID)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(order) == 0 {
		return []store.ConsumerUsageRow{}, nil
	}
	if includeBreakdowns {
		if err := s.collectUsageMap(ctx, `SELECT `+cid+`, COALESCE(NULLIF(error_code,''),'unknown'), COUNT(*) FROM invocations WHERE `+where+` AND outcome='`+store.OutcomeDenied+`' GROUP BY 1,2`, args, byID, func(r *store.ConsumerUsageRow) map[string]int64 { return r.Denials }); err != nil {
			return nil, err
		}
		if err := s.collectUsageMap(ctx, `SELECT `+cid+`, channel, COUNT(*) FROM invocations WHERE `+where+` GROUP BY 1,2`, args, byID, func(r *store.ConsumerUsageRow) map[string]int64 { return r.Channels }); err != nil {
			return nil, err
		}
	}
	out := make([]store.ConsumerUsageRow, 0, len(order))
	for _, id := range order {
		out = append(out, *byID[id])
	}
	return out, nil
}

func (s *Store) collectUsageMap(ctx context.Context, query string, args []any, byID map[string]*store.ConsumerUsageRow, pick func(*store.ConsumerUsageRow) map[string]int64) error {
	rows, err := s.ro().QueryContext(ctx, s.q(query), args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id, label string
		var count int64
		if err := rows.Scan(&id, &label, &count); err != nil {
			return err
		}
		if row := byID[id]; row != nil {
			pick(row)[label] = count
		}
	}
	return rows.Err()
}
