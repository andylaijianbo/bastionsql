package governance

import (
	"context"
	"fmt"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// UsageAnomaly is one rule hit on a consumer's traffic compared with the
// preceding window. Rules are intentionally simple and explainable.
type UsageAnomaly struct {
	ConsumerID        string  `json:"consumerId"`
	Rule              string  `json:"rule"`
	Severity          string  `json:"severity"`
	Requests          int64   `json:"requests"`
	PreviousRequests  int64   `json:"previousRequests"`
	ErrorRate         float64 `json:"errorRate"`
	PreviousErrorRate float64 `json:"previousErrorRate"`
	P95Ms             *int    `json:"p95Ms,omitempty"`
	PreviousP95Ms     *int    `json:"previousP95Ms,omitempty"`
	Message           string  `json:"message"`
}

// DetectUsageAnomalies compares the current reporting window with the
// preceding equal-length window.
func DetectUsageAnomalies(current, previous []store.ConsumerUsageRow) []UsageAnomaly {
	prevByID := make(map[string]store.ConsumerUsageRow, len(previous))
	for _, p := range previous {
		prevByID[p.ConsumerID] = p
	}
	var out []UsageAnomaly
	for _, cur := range current {
		prev := prevByID[cur.ConsumerID]
		base := UsageAnomaly{
			ConsumerID: cur.ConsumerID, Requests: cur.Requests, PreviousRequests: prev.Requests,
			ErrorRate: cur.ErrorRate, PreviousErrorRate: prev.ErrorRate, P95Ms: cur.P95Ms, PreviousP95Ms: prev.P95Ms,
		}
		if cur.Requests >= 50 && float64(cur.Requests) >= 3*float64(max(prev.Requests, 1)) {
			a := base
			a.Rule, a.Severity = "call_surge", "warning"
			a.Message = fmt.Sprintf("%d calls vs %d in the previous window", cur.Requests, prev.Requests)
			out = append(out, a)
		}
		spike := cur.Requests >= 20 && prev.Requests >= 20 && cur.ErrorRate >= 0.2 && cur.ErrorRate >= 2*prev.ErrorRate+1e-9
		if spike || (cur.Requests >= 20 && cur.ErrorRate >= 0.2 && prev.Requests < 20) {
			a := base
			a.Rule, a.Severity = "high_error_rate", "critical"
			if spike {
				a.Rule = "error_rate_spike"
			}
			a.Message = fmt.Sprintf("%.1f%% non-allow calls vs %.1f%% previously", cur.ErrorRate*100, prev.ErrorRate*100)
			out = append(out, a)
		}
		if cur.P95Ms != nil && cur.Requests >= 20 {
			if prev.P95Ms != nil && *cur.P95Ms >= 2**prev.P95Ms && *cur.P95Ms >= 500 {
				a := base
				a.Rule, a.Severity = "p95_spike", "warning"
				a.Message = fmt.Sprintf("p95 %d ms vs %d ms previously", *cur.P95Ms, *prev.P95Ms)
				out = append(out, a)
			} else if *cur.P95Ms >= 2000 {
				a := base
				a.Rule, a.Severity = "high_latency", "warning"
				a.Message = fmt.Sprintf("p95 %d ms", *cur.P95Ms)
				out = append(out, a)
			}
		}
	}
	return out
}

// NotifyUsageAnomalies evaluates the last 24 hours against the previous 24
// hours and publishes one usage.anomaly event per consumer/rule/day.
func (s *Service) NotifyUsageAnomalies(ctx context.Context, now time.Time) error {
	cur, err := s.store.ConsumerUsageSummary(ctx, now.Add(-24*time.Hour), now, "")
	if err != nil {
		return err
	}
	prev, err := s.store.ConsumerUsageSummary(ctx, now.Add(-48*time.Hour), now.Add(-24*time.Hour), "")
	if err != nil {
		return err
	}
	day := now.UTC().Format(time.DateOnly)
	for _, a := range DetectUsageAnomalies(cur, prev) {
		key := day + "|" + a.ConsumerID + "|" + a.Rule
		claimed, err := s.claimAnomalyAlert(ctx, key, now)
		if err != nil {
			return err
		}
		if !claimed {
			continue
		}
		s.publish(ctx, "usage.anomaly", "", "", map[string]any{
			"consumerId": a.ConsumerID, "rule": a.Rule, "severity": a.Severity, "message": a.Message,
			"requests": a.Requests, "previousRequests": a.PreviousRequests,
			"errorRate": a.ErrorRate, "p95Ms": a.P95Ms,
		})
	}
	return nil
}

const anomalyAlertDedupTTL = 48 * time.Hour

func (s *Service) claimAnomalyAlert(ctx context.Context, key string, now time.Time) (bool, error) {
	if s.store != nil {
		expiresAt := now.UTC().Add(anomalyAlertDedupTTL)
		if floor := time.Now().UTC().Add(anomalyAlertDedupTTL); expiresAt.Before(floor) {
			expiresAt = floor
		}
		return s.store.ClaimAlertDedup(ctx, key, expiresAt)
	}
	s.anomalyMu.Lock()
	defer s.anomalyMu.Unlock()
	if s.anomalySeen == nil {
		s.anomalySeen = map[string]bool{}
	}
	if s.anomalySeen[key] {
		return false, nil
	}
	s.anomalySeen[key] = true
	return true, nil
}
