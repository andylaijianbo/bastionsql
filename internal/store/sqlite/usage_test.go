package sqlite_test

import (
	"context"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func TestConsumerUsageAggregatesTraffic(t *testing.T) {
	ctx := context.Background()
	st := newDeliveryStore(t)
	now := time.Now().UTC()
	var batch []store.InvocationRecord
	for i := 0; i < 10; i++ {
		outcome, code := store.OutcomeAllow, ""
		if i == 9 {
			outcome, code = store.OutcomeDenied, "BASTION_FORBIDDEN"
		}
		batch = append(batch, store.InvocationRecord{
			ID: "inv_u_" + string(rune('a'+i)), ConsumerID: "cons_usage", BindingID: "bind_u", APIID: "orders",
			Environment: "prod", Channel: []string{"http", "mcp"}[i%2], Outcome: outcome, ErrorCode: code,
			DurationMs: (i + 1) * 10, RowCount: 5, ResponseBytes: 100, AgentSessionID: "agent-1",
			CreatedAt: now.Add(-time.Duration(10-i) * time.Minute),
		})
	}
	// Authoring calls are excluded from consumer accounting.
	batch = append(batch, store.InvocationRecord{
		ID: "inv_u_author", ConsumerID: "cons_usage", APIID: "orders", Environment: "prod",
		Channel: store.ChannelWorkflowDebug, Outcome: store.OutcomeAllow, RowCount: 99, CreatedAt: now,
	})
	if err := st.RecordInvocationsBatch(ctx, batch); err != nil {
		t.Fatalf("RecordInvocationsBatch: %v", err)
	}
	rows, err := st.ConsumerUsage(ctx, now.Add(-time.Hour), now.Add(time.Minute), "prod")
	if err != nil {
		t.Fatalf("ConsumerUsage: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("expected one consumer, got %+v", rows)
	}
	r := rows[0]
	if r.ConsumerID != "cons_usage" || r.Requests != 10 || r.Allowed != 9 || r.Denied != 1 || r.Errors != 0 {
		t.Fatalf("unexpected counters: %+v", r)
	}
	if r.Rows != 50 || r.Bytes != 1000 || r.AgentCalls != 10 {
		t.Fatalf("unexpected row/byte/agent totals: %+v", r)
	}
	if r.P95Ms == nil || *r.P95Ms != 100 {
		t.Fatalf("unexpected p95: %+v", r.P95Ms)
	}
	if r.Channels["http"] != 5 || r.Channels["mcp"] != 5 || r.Denials["BASTION_FORBIDDEN"] != 1 {
		t.Fatalf("unexpected breakdowns: channels=%+v denials=%+v", r.Channels, r.Denials)
	}
	if r.ErrorRate < 0.099 || r.ErrorRate > 0.101 {
		t.Fatalf("unexpected error rate %v", r.ErrorRate)
	}
	empty, err := st.ConsumerUsage(ctx, now.Add(-48*time.Hour), now.Add(-47*time.Hour), "prod")
	if err != nil || len(empty) != 0 {
		t.Fatalf("expected no rows in an empty window, got %+v (%v)", empty, err)
	}
}
