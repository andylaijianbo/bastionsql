package sqlstore

import (
	"context"
	"database/sql"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// Use the nearest-rank percentile over every call, including failures. A total
// computed from daily percentiles would give busy and quiet days equal weight.
func (s *Store) InvocationTrends(ctx context.Context, start, end time.Time, env, apiID, consumerID string) (*store.InvocationTrends, error) {
	day := "substr(created_at,1,10)"
	if s.dialect.IsPG() {
		day = "to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD')"
	}
	where := "environment=? AND created_at>=? AND created_at<? AND " + sqlExcludeAuthoringChannels + " AND (consumer_id IS NULL OR consumer_id<>? OR release_no>0)"
	args := []any{env, s.timeArg(start), s.timeArg(end), store.AcceptanceRunnerConsumerID}
	if apiID != "" {
		where += " AND api_id=?"
		args = append(args, apiID)
	}
	if consumerID != "" {
		where += " AND consumer_id=?"
		args = append(args, consumerID)
	}
	q := "WITH sample AS (SELECT " + day + " AS day,duration_ms,lower(outcome) AS outcome,error_code FROM invocations WHERE " + where + `),
 ranked AS (SELECT *,ROW_NUMBER() OVER(PARTITION BY day ORDER BY duration_ms) AS ix,COUNT(*) OVER(PARTITION BY day) AS n,
 ROW_NUMBER() OVER(ORDER BY duration_ms) AS total_ix,COUNT(*) OVER() AS total_n FROM sample)
 SELECT 'day',day,COUNT(*),SUM(CASE WHEN outcome='` + store.OutcomeAllow + `' THEN 0 ELSE 1 END),MAX(CASE WHEN ix=(95*n+99)/100 THEN duration_ms END) FROM ranked GROUP BY day
 UNION ALL SELECT 'total','',COUNT(*),COALESCE(SUM(CASE WHEN outcome='` + store.OutcomeAllow + `' THEN 0 ELSE 1 END),0),MAX(CASE WHEN total_ix=(95*total_n+99)/100 THEN duration_ms END) FROM ranked
 UNION ALL SELECT 'denial',COALESCE(NULLIF(error_code,''),'unknown'),COUNT(*),0,NULL FROM sample WHERE outcome='` + store.OutcomeDenied + `' GROUP BY COALESCE(NULLIF(error_code,''),'unknown')`
	incomplete, err := s.InvocationWindowIncomplete(ctx, env, start, end)
	if err != nil {
		return nil, err
	}
	rows, err := s.ro().QueryContext(ctx, s.q(q), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := &store.InvocationTrends{Incomplete: incomplete, Denials: map[string]int64{}, Days: []store.TrendPoint{}}
	daily := map[string]store.TrendPoint{}
	for rows.Next() {
		var kind, label string
		var pt store.TrendPoint
		var p95 sql.NullInt64
		if err := rows.Scan(&kind, &label, &pt.Calls, &pt.Failures, &p95); err != nil {
			return nil, err
		}
		if p95.Valid {
			ms := int(p95.Int64)
			pt.P95 = &ms
		}
		switch kind {
		case "day":
			pt.Day = label
			daily[label] = pt
		case "total":
			out.Total = pt
		case "denial":
			out.Denials[label] = pt.Calls
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for d := start.UTC(); d.Before(end); d = d.AddDate(0, 0, 1) {
		key := d.Format(time.DateOnly)
		p := daily[key]
		p.Day = key
		out.Days = append(out.Days, p)
	}
	return out, nil
}
