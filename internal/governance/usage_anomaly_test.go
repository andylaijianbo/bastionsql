package governance

import (
	"testing"

	"github.com/bastionsql/bastionsql/internal/store"
)

func intPtr(v int) *int { return &v }

func TestDetectUsageAnomalies(t *testing.T) {
	current := []store.ConsumerUsageRow{
		{ConsumerID: "c-surge", Requests: 120, Allowed: 120},
		{ConsumerID: "c-errors", Requests: 40, Allowed: 20, ErrorRate: 0.5, Denied: 20},
		{ConsumerID: "c-p95", Requests: 30, Allowed: 30, P95Ms: intPtr(1200)},
		{ConsumerID: "c-quiet", Requests: 5, Allowed: 5},
	}
	previous := []store.ConsumerUsageRow{
		{ConsumerID: "c-surge", Requests: 20, Allowed: 20},
		{ConsumerID: "c-errors", Requests: 40, Allowed: 38, ErrorRate: 0.05},
		{ConsumerID: "c-p95", Requests: 30, Allowed: 30, P95Ms: intPtr(200)},
		{ConsumerID: "c-quiet", Requests: 6, Allowed: 6},
	}
	got := DetectUsageAnomalies(current, previous)
	rules := map[string]string{}
	for _, a := range got {
		rules[a.ConsumerID] = a.Rule
	}
	if rules["c-surge"] != "call_surge" || rules["c-errors"] != "error_rate_spike" || rules["c-p95"] != "p95_spike" {
		t.Fatalf("unexpected anomaly rules: %+v", got)
	}
	if _, found := rules["c-quiet"]; found {
		t.Fatalf("quiet consumer must not be flagged: %+v", got)
	}
	single := DetectUsageAnomalies(
		[]store.ConsumerUsageRow{{ConsumerID: "c", Requests: 25, Allowed: 10, ErrorRate: 0.6}},
		nil,
	)
	if len(single) != 1 || single[0].Rule != "high_error_rate" {
		t.Fatalf("expected high_error_rate without baseline: %+v", single)
	}
	if none := DetectUsageAnomalies([]store.ConsumerUsageRow{{ConsumerID: "c", Requests: 2, Allowed: 2}}, nil); len(none) != 0 {
		t.Fatalf("tiny samples must not alert: %+v", none)
	}
}
