package sqlite_test

import (
	"context"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func TestBindingQuotaFieldsRoundTrip(t *testing.T) {
	ctx := context.Background()
	st := newDeliveryStore(t)
	want := store.AccessBindingRecord{
		ID: "bind_q", ConsumerID: "cons_q", APIID: "orders_q", Environment: "prod",
		RateLimitPerMin: 120, DailyRequestQuota: 5000, MonthlyRequestQuota: 100000,
		MaxRowsPerRequest: 250, DailyRowBudget: 50000, MonthlyRowBudget: 1000000, DailyByteBudget: 10485760,
		ApprovedBy: "admin",
	}
	if err := st.UpsertBinding(ctx, want); err != nil {
		t.Fatalf("UpsertBinding: %v", err)
	}
	got, err := st.GetBinding(ctx, "cons_q", "orders_q", "prod")
	if err != nil || got == nil {
		t.Fatalf("GetBinding: %v", err)
	}
	if got.DailyRequestQuota != 5000 || got.MonthlyRequestQuota != 100000 || got.MaxRowsPerRequest != 250 ||
		got.DailyRowBudget != 50000 || got.MonthlyRowBudget != 1000000 || got.DailyByteBudget != 10485760 {
		t.Fatalf("quota fields were not persisted: %+v", got)
	}
}
