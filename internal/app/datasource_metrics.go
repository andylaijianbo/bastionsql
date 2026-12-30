package app

import (
	"sort"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/ops"
)

// datasourceMetrics merges circuit-breaker snapshots and rate-limit counts
// into one row per datasource that appears in either, sorted by ID. A
// datasource with no circuit slot reports closed.
func datasourceMetrics(circuits []guardrails.CircuitSnapshot, rateLimited map[string]uint64) []ops.DatasourceMetric {
	rows := make(map[string]*ops.DatasourceMetric, len(circuits)+len(rateLimited))
	get := func(id string) *ops.DatasourceMetric {
		row := rows[id]
		if row == nil {
			row = &ops.DatasourceMetric{ID: id, CircuitState: ops.CircuitStateClosed}
			rows[id] = row
		}
		return row
	}
	for _, c := range circuits {
		row := get(c.Key)
		row.CircuitRejections, row.CircuitTrips = c.Rejections, c.Trips
		switch c.State {
		case guardrails.CircuitOpen:
			row.CircuitState = ops.CircuitStateOpen
		case guardrails.CircuitHalfOpen:
			row.CircuitState = ops.CircuitStateHalfOpen
		}
	}
	for id, n := range rateLimited {
		get(id).RateLimitRejections = n
	}
	out := make([]ops.DatasourceMetric, 0, len(rows))
	for _, row := range rows {
		out = append(out, *row)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}
