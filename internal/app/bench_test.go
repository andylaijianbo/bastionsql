package app_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/app"
	bconfig "github.com/andylaijianbo/bastionsql/v2/internal/config"
	"github.com/andylaijianbo/bastionsql/v2/internal/demo"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/ratelimit"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
)

func setupBenchApp(b *testing.B) (*app.App, func()) {
	b.Helper()
	ctx := context.Background()
	tmpDir := b.TempDir()
	dsn := filepath.Join(tmpDir, "bench-meta.db")
	cfg := bconfig.Config{
		Mode:           "test",
		Role:           bconfig.RoleAll,
		ListenAddr:     "127.0.0.1:0",
		StoreDialect:   "sqlite",
		StoreDSN:       dsn,
		MasterKeyID:    "k1",
		MasterKey:      "bench-master-key-0123456789abcde",
		AuditHMACKey:   "bench-hmac-key-0123456789abcdef0",
		ParamHashKey:   "bench-param-key-0123456789abcdef",
		AllowPrivateIP: true,
	}
	rt, err := app.Build(ctx, cfg, testAssets())
	if err != nil {
		b.Fatalf("app.Build: %v", err)
	}
	seeded, err := demo.Seed(ctx, rt.Store, rt.Governance)
	if err != nil {
		_ = rt.Close()
		b.Fatalf("demo.Seed: %v", err)
	}
	rt.Datasources.RegisterSQLiteDB(seeded.Datasource, seeded.BusinessDB)
	_ = rt.ExecService.Catalog().Reload(ctx)
	// Bump binding rate limit so benchmarks measure execution path, not 429s.
	for _, apiID := range []string{"commerce-orders", "regional-orders", "customer-profiles"} {
		_ = rt.Store.UpsertBinding(ctx, store.AccessBindingRecord{
			ID: "bind_ai_" + apiID, ConsumerID: "demo-ai-assistant", APIID: apiID,
			Environment: "prod", RateLimitPerMin: 1_000_000_000, ApprovedBy: "admin",
		})
	}
	_ = rt.Store.EventBus().Publish(ctx, store.DomainEvent{Type: "binding.changed"})

	return rt, func() {
		_ = seeded.Close()
		_ = rt.Close()
	}
}

func BenchmarkDataPlaneHTTPInvoke(b *testing.B) {
	rt, cleanup := setupBenchApp(b)
	defer cleanup()

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		req := httptest.NewRequest(http.MethodGet, "/svc/commerce/orders?env=prod&status=paid", nil)
		req.Header.Set("Authorization", "Bearer "+demo.DemoConsumerAIToken)
		req.Header.Set("Accept", "application/json, text/event-stream")
		rr := httptest.NewRecorder()
		rt.Router.ServeHTTP(rr, req)
		if rr.Code != http.StatusOK {
			b.Fatalf("unexpected status %d: %s", rr.Code, rr.Body.String())
		}
	}
}

func BenchmarkDataPlaneOpenAPI(b *testing.B) {
	rt, cleanup := setupBenchApp(b)
	defer cleanup()

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		req := httptest.NewRequest(http.MethodGet, "/svc/_openapi?env=prod", nil)
		req.Header.Set("Authorization", "Bearer "+demo.DemoConsumerAIToken)
		req.Header.Set("Accept", "application/json, text/event-stream")
		rr := httptest.NewRecorder()
		rt.Router.ServeHTTP(rr, req)
		if rr.Code != http.StatusOK {
			b.Fatalf("unexpected status %d: %s", rr.Code, rr.Body.String())
		}
	}
}

func BenchmarkMCPConsumerToolCall(b *testing.B) {
	rt, cleanup := setupBenchApp(b)
	defer cleanup()

	bodyBytes, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "bastion_invoke_api",
			"arguments": map[string]any{
				"apiId":       "commerce-orders",
				"environment": "prod",
				"params":      map[string]any{"status": "paid"},
			},
		},
	})

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(bodyBytes))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+demo.DemoConsumerAIToken)
		req.Header.Set("Accept", "application/json, text/event-stream")
		rr := httptest.NewRecorder()
		rt.Router.ServeHTTP(rr, req)
		if rr.Code != http.StatusOK {
			b.Fatalf("unexpected status %d: %s", rr.Code, rr.Body.String())
		}
	}
}

func BenchmarkSQLiteAuditAndInvocationWrites(b *testing.B) {
	rt, cleanup := setupBenchApp(b)
	defer cleanup()
	ctx := context.Background()

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := rt.Store.AppendAudit(ctx, audit.Event{
			EventID:      fmt.Sprintf("bench-evt-%d", i),
			ActorID:      "bench",
			Action:       "bench.write",
			ResourceType: "api",
			ResourceID:   "commerce-orders",
			Summary:      "bench",
			MetadataJSON: "{}",
		}); err != nil {
			b.Fatal(err)
		}
		if err := rt.Store.RecordInvocationsBatch(ctx, []store.InvocationRecord{{
			ID:          fmt.Sprintf("bench-inv-%d", i),
			ConsumerID:  "demo-ai-assistant",
			BindingID:   "bind_ai_commerce-orders",
			APIID:       "commerce-orders",
			ReleaseNo:   1,
			Environment: "prod",
			Channel:     "http",
			Outcome:     "allow",
			DurationMs:  1,
			RowCount:    3,
		}}); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkDataPlaneHTTPInvokeParallel(b *testing.B) {
	b.Run("CacheMiss", func(b *testing.B) {
		rt, cleanup := setupBenchApp(b)
		defer cleanup()
		b.ReportAllocs()
		b.ResetTimer()
		b.RunParallel(func(pb *testing.PB) {
			n := 0
			for pb.Next() {
				n++
				req := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/svc/commerce/orders?env=prod&status=paid&limit=%d", (n%10)+1), nil)
				req.Header.Set("Authorization", "Bearer "+demo.DemoConsumerAIToken)
				req.Header.Set("Accept", "application/json, text/event-stream")
				rr := httptest.NewRecorder()
				rt.Router.ServeHTTP(rr, req)
				if rr.Code != http.StatusOK {
					b.Fatalf("unexpected status %d: %s", rr.Code, rr.Body.String())
				}
			}
		})
	})

	b.Run("CacheHit", func(b *testing.B) {
		rt, cleanup := setupBenchApp(b)
		defer cleanup()
		// Prime cache cleanly.
		warm := httptest.NewRequest(http.MethodGet, "/svc/commerce/orders?env=prod&status=paid", nil)
		warm.Header.Set("Authorization", "Bearer "+demo.DemoConsumerAIToken)
		warmRR := httptest.NewRecorder()
		rt.Router.ServeHTTP(warmRR, warm)
		if warmRR.Code != http.StatusOK {
			b.Fatalf("warmup failed: %d", warmRR.Code)
		}
		b.ReportAllocs()
		b.ResetTimer()
		b.RunParallel(func(pb *testing.PB) {
			for pb.Next() {
				req := httptest.NewRequest(http.MethodGet, "/svc/commerce/orders?env=prod&status=paid", nil)
				req.Header.Set("Authorization", "Bearer "+demo.DemoConsumerAIToken)
				req.Header.Set("Accept", "application/json, text/event-stream")
				rr := httptest.NewRecorder()
				rt.Router.ServeHTTP(rr, req)
				if rr.Code != http.StatusOK {
					b.Fatalf("unexpected status %d: %s", rr.Code, rr.Body.String())
				}
			}
		})
	})

	b.Run("ETag304", func(b *testing.B) {
		rt, cleanup := setupBenchApp(b)
		defer cleanup()
		warm := httptest.NewRequest(http.MethodGet, "/svc/commerce/orders?env=prod&status=paid", nil)
		warm.Header.Set("Authorization", "Bearer "+demo.DemoConsumerAIToken)
		warmRR := httptest.NewRecorder()
		rt.Router.ServeHTTP(warmRR, warm)
		etag := warmRR.Header().Get("ETag")
		if warmRR.Code != http.StatusOK || etag == "" {
			b.Fatalf("warmup failed: code=%d etag=%q", warmRR.Code, etag)
		}
		b.ReportAllocs()
		b.ResetTimer()
		b.RunParallel(func(pb *testing.PB) {
			for pb.Next() {
				req := httptest.NewRequest(http.MethodGet, "/svc/commerce/orders?env=prod&status=paid", nil)
				req.Header.Set("Authorization", "Bearer "+demo.DemoConsumerAIToken)
				req.Header.Set("Accept", "application/json, text/event-stream")
				req.Header.Set("If-None-Match", etag)
				rr := httptest.NewRecorder()
				rt.Router.ServeHTTP(rr, req)
				if rr.Code != http.StatusNotModified {
					b.Fatalf("expected 304, got %d", rr.Code)
				}
			}
		})
	})
}

func BenchmarkMCPConsumerDirectModeParallel(b *testing.B) {
	rt, cleanup := setupBenchApp(b)
	defer cleanup()

	bodyBytes, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "commerce_orders",
			"arguments": map[string]any{
				"status": "paid",
			},
		},
	})

	b.ReportAllocs()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			req := httptest.NewRequest(http.MethodPost, "/mcp?mode=direct", bytes.NewReader(bodyBytes))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+demo.DemoConsumerAIToken)
			req.Header.Set("Accept", "application/json, text/event-stream")
			rr := httptest.NewRecorder()
			rt.Router.ServeHTTP(rr, req)
			if rr.Code != http.StatusOK {
				b.Fatalf("unexpected status %d: %s", rr.Code, rr.Body.String())
			}
		}
	})
}

func BenchmarkCircuitBreakerAndRateLimiterContention(b *testing.B) {
	cb := guardrails.NewCircuitBreaker(5, 0)
	lim := ratelimit.NewLimiter(nil)
	ctx := context.Background()
	keys := []string{"k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8"}

	b.ReportAllocs()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		i := 0
		for pb.Next() {
			k := keys[i&7]
			i++
			if err := cb.Allow(k); err != nil {
				b.Fatal(err)
			}
			cb.RecordSuccess(k)
			if _, err := lim.AllowWithInfo(ctx, k, 1_000_000_000); err != nil {
				b.Fatal(err)
			}
		}
	})
}
