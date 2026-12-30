package app_test

import (
	"context"
	"database/sql"
	"errors"
	"net/http/httptest"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/app"
	"github.com/andylaijianbo/bastionsql/v2/internal/config"
	"github.com/andylaijianbo/bastionsql/v2/internal/demo"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

type intermittentInvocationStore struct {
	store.Store
	failures   atomic.Int32
	gapOffline atomic.Bool
}

func (s *intermittentInvocationStore) RecordInvocationsBatch(ctx context.Context, batch []store.InvocationRecord) error {
	if s.failures.Add(-1) >= 0 {
		return errors.New("invocation storage offline")
	}
	return s.Store.(interface {
		RecordInvocationsBatch(context.Context, []store.InvocationRecord) error
	}).RecordInvocationsBatch(ctx, batch)
}
func (s *intermittentInvocationStore) RecordInvocationGap(ctx context.Context, env string, first, last time.Time) error {
	if s.gapOffline.Load() {
		return errors.New("gap storage offline")
	}
	return s.Store.RecordInvocationGap(ctx, env, first, last)
}
func TestInvocationOutage(t *testing.T) {
	testWorkbenchStores(t, func(t *testing.T, rt *app.App) {
		ctx := context.Background()
		db := rt.Store.(interface{ DB() *sql.DB }).DB()
		if _, err := db.Exec("UPDATE access_bindings SET created_at='2001-01-01T00:00:00Z' WHERE id='bind_reader_customers'"); err != nil {
			t.Fatal(err)
		}
		flags := func() []string {
			grants, err := rt.Governance.GrantAssessments(ctx, "prod")
			if err != nil {
				t.Fatal(err)
			}
			for _, g := range grants {
				if g.Binding.ID == "bind_reader_customers" {
					return g.Flags
				}
			}
			t.Fatal("missing grant")
			return nil
		}
		if !slices.Contains(flags(), "inactive") {
			t.Fatal("expected an inactive grant before the outage")
		}
		backend := &intermittentInvocationStore{Store: rt.Store}
		service := engine.NewExecutionService(backend, nil, nil, nil, nil)
		t.Cleanup(func() {
			if err := service.Close(); err != nil {
				t.Error(err)
			}
		})
		call := func() {
			_, err := service.ExecuteConsume(ctx, engine.ConsumeRequest{CredentialToken: demo.DemoConsumerReaderKey, APIID: "inventory-restock", Environment: "prod"})
			if err == nil {
				t.Fatal("expected access denial for this application")
			}
			if err := service.FlushInvocations(ctx); err != nil {
				t.Fatal(err)
			}
		}
		backend.failures.Store(1)
		call()
		failed, recovered, lost := service.InvocationWriteStats()
		if failed != 1 || recovered != 1 || lost != 0 {
			t.Fatalf("recovery counters %d/%d/%d", failed, recovered, lost)
		}
		backend.failures.Store(2)
		backend.gapOffline.Store(true)
		call()
		backend.gapOffline.Store(false)
		if err := service.FlushInvocations(ctx); err != nil {
			t.Fatal(err)
		}
		failed, recovered, lost = service.InvocationWriteStats()
		if failed != 3 || recovered != 1 || lost != 1 {
			t.Fatalf("outage counters %d/%d/%d", failed, recovered, lost)
		}
		now := time.Now().UTC()
		for _, env := range []string{"prod", "dev"} {
			trend, err := rt.Store.InvocationTrends(ctx, now.Add(-time.Hour), now, env, "inventory-restock", "demo-orders-reader")
			if err != nil || trend.Incomplete != (env == "prod") || (env == "prod" && trend.Total.Calls != 1) {
				t.Fatalf("%s trend: %+v %v", env, trend, err)
			}
		}
		after := flags()
		if !slices.Contains(after, "incomplete") || slices.Contains(after, "inactive") {
			t.Fatalf("outage flags: %v", after)
		}
	})
}

func TestInventoryPreviewAndReplay(t *testing.T) {
	rt, seed := buildSeededTestApp(t, config.RoleAll, "file:"+t.Name()+"?mode=memory&cache=shared")
	stock := func() int {
		var qty int
		if err := seed.BusinessDB.QueryRow("SELECT stock_qty FROM inventory WHERE sku='SKU-100'").Scan(&qty); err != nil {
			t.Fatal(err)
		}
		return qty
	}
	headers := map[string]string{"X-Bastion-Expected-Release": "inventory-restock@prod#v1", "X-Bastion-Expected-Consumer": "demo-ai-assistant"}
	call := func(mode string) *httptest.ResponseRecorder {
		return doReq(t, rt.Router, "POST", "/svc/inventory/restock?env=prod&mode="+mode, demo.DemoConsumerAIToken, nil, headers, map[string]any{"sku": "SKU-100", "delta": 3})
	}
	start := stock()
	preview := readResult[engine.ConsumeResponse](t, call("dry-run"))
	if preview.Meta.Metadata["dryRun"] != true || stock() != start {
		t.Fatalf("preview: %+v", preview.Meta)
	}
	headers["Idempotency-Key"] = "restock-preview-test"
	headers["X-Bastion-Expected-Release"] = "inventory-restock@prod#v2"
	if call("").Code < 400 || stock() != start {
		t.Fatal("stale preview committed")
	}
	headers["X-Bastion-Expected-Release"] = "inventory-restock@prod#v1"
	for _, replay := range []bool{false, true} {
		result := readResult[engine.ConsumeResponse](t, call(""))
		if stock() != start+3 || result.Meta.Metadata["replayed"] != replay || result.Meta.Metadata["affectedRows"] != float64(1) {
			t.Fatalf("commit/replay: %+v stock=%d", result.Meta, stock())
		}
	}
}

func TestImpactAfterInvocationRetention(t *testing.T) {
	testWorkbenchStores(t, func(t *testing.T, rt *app.App) {
		ctx := context.Background()
		candidates, err := rt.Store.ListCandidates(ctx, "customer-profiles")
		if err != nil || len(candidates) == 0 {
			t.Fatalf("seed candidate: %v", err)
		}
		c := candidates[0]
		now := time.Now().UTC()
		for name, days := range map[string]int{"older": 10, "recent": 1} {
			err := rt.Store.RecordInvocationsBatch(ctx, []store.InvocationRecord{{
				ID: name, APIID: c.APIID, ConsumerID: name, Environment: c.Environment,
				Channel: store.ChannelHTTP, Outcome: store.OutcomeAllow, ReleaseNo: 1,
				CreatedAt: now.AddDate(0, 0, -days),
			}})
			if err != nil {
				t.Fatal(err)
			}
		}
		before, err := rt.Governance.CandidateImpact(ctx, c.ID)
		if err != nil || before.Incomplete || !slices.Contains(before.ObservedConsumers, "older") {
			t.Fatalf("before retention: %+v, %v", before, err)
		}
		if _, err := rt.Store.PurgeInvocations(ctx, now.AddDate(0, 0, -7), 500); err != nil {
			t.Fatal(err)
		}
		after, err := rt.Governance.CandidateImpact(ctx, c.ID)
		if err != nil || !after.Incomplete || slices.Contains(after.ObservedConsumers, "older") || !slices.Contains(after.ObservedConsumers, "recent") {
			t.Fatalf("after retention: %+v, %v", after, err)
		}
	})
}
