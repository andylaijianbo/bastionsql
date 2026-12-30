package app

import (
	"reflect"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/ops"
)

func TestDatasourceMetricsMergesCircuitAndRateLimit(t *testing.T) {
	got := datasourceMetrics(
		[]guardrails.CircuitSnapshot{
			{Key: "b", State: guardrails.CircuitOpen, Rejections: 4, Trips: 1},
			{Key: "c", State: guardrails.CircuitHalfOpen},
		},
		map[string]uint64{"a": 3, "b": 2},
	)
	want := []ops.DatasourceMetric{
		{ID: "a", CircuitState: ops.CircuitStateClosed, RateLimitRejections: 3},
		{ID: "b", CircuitState: ops.CircuitStateOpen, CircuitRejections: 4, CircuitTrips: 1, RateLimitRejections: 2},
		{ID: "c", CircuitState: ops.CircuitStateHalfOpen},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("datasourceMetrics = %+v, want %+v", got, want)
	}
}
