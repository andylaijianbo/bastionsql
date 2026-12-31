package engine

import (
	"context"
	"database/sql"
	"encoding/json"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	_ "modernc.org/sqlite"
)

func TestResponseCacheTenantIsolationSingleflightAndPurge(t *testing.T) {
	rc := NewResponseCache(64)
	var hits atomic.Int32
	fn := func() (ConsumeResponse, error) {
		hits.Add(1)
		time.Sleep(15 * time.Millisecond)
		return ConsumeResponse{RawData: json.RawMessage(`[{"id":1}]`)}, nil
	}

	kA := buildResponseCacheKey("api1", "prod", 1, "h1", "p1", "alice", "sales", "cn-east", true, nil, []string{"id:Allowed:"}, nil, 10, 100, 0)
	kB := buildResponseCacheKey("api1", "prod", 1, "h1", "p1", "bob", "finance", "us-west", true, nil, []string{"id:Allowed:"}, nil, 10, 100, 0)
	if kA == kB {
		t.Fatalf("expected distinct cache keys for distinct OBO identities")
	}

	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, _, _, err := rc.Do(kA, "api1", 10*time.Second, 64, fn); err != nil {
				t.Errorf("Do error: %v", err)
			}
		}()
	}
	wg.Wait()
	if got := hits.Load(); got != 1 {
		t.Fatalf("expected singleflight to invoke fn once, got %d", got)
	}

	// Independent OBO scope misses once then caches
	if _, hit, _, err := rc.Do(kB, "api1", 10*time.Second, 64, fn); err != nil || hit {
		t.Fatalf("expected OBO scope kB to miss first, got hit=%v err=%v", hit, err)
	}
	if _, hit, _, err := rc.Do(kB, "api1", 10*time.Second, 64, fn); err != nil || !hit {
		t.Fatalf("expected OBO scope kB to hit second, got hit=%v err=%v", hit, err)
	}

	// Purge api1 clears both entries
	if purged := rc.Purge("api1"); purged != 2 {
		t.Fatalf("expected 2 purged entries, got %d", purged)
	}
	if _, _, ok := rc.Get(kA, time.Now().UTC()); ok {
		t.Fatalf("expected kA gone after Purge")
	}
}

func TestExecutionServiceCacheIsolationAndPurge(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("engine-cache-secret-32-bytes!!!!"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("engine-cache-hmac-32-bytes-len!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	bizDB, err := sql.Open("sqlite", "file:engine_cache_biz?mode=memory&cache=shared")
	if err != nil {
		t.Fatalf("open bizDB: %v", err)
	}
	defer func() { _ = bizDB.Close() }()
	_, _ = bizDB.Exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY, region TEXT, amount INTEGER); INSERT INTO orders VALUES (1, 'cn-east', 100), (2, 'us-west', 200);`)

	_ = st.UpsertDatasource(ctx, store.DatasourceRecord{ID: "ds1", Name: "DS", Dialect: "sqlite", Environment: "prod", Status: "connected"}, store.DatasourceConnection{RawPath: ":memory:"})
	an, _ := sqlast.NewAnalyzer(64, 2)
	_, _ = an.Warmup()
	dsReg := datasource.NewRegistry(st, datasource.NewNetGuard([]string{"127.0.0.1"}, true))
	dsReg.RegisterSQLiteDB("ds1", bizDB)
	defer func() { _ = dsReg.Close() }()

	svc := NewExecutionService(st, executor.NewRegistry(executor.NewSQLReadExecutor(dsReg, an)), nil, nil, []byte("pk"))
	defer func() { _ = svc.Close() }()

	def := contract.APIDefinition{
		API: contract.APIMeta{
			ID: "cached_orders", Name: "Cached Orders", Kind: contract.KindSQLRead, Method: "GET", Path: "/cached/orders", DataSource: "ds1",
			Cache:      &contract.CacheConfig{Enabled: true, TTLSeconds: 60},
			Deprecated: true, SunsetAt: "Wed, 01 Jul 2027 00:00:00 GMT",
			Agentic: &contract.AgenticConfig{OBOEnabled: true, OBORequired: true, RowScope: &contract.RowScopeSpec{RegionColumn: "region"}},
		},
		SQL:    "SELECT id, region, amount FROM orders ORDER BY id ASC",
		Fields: []contract.FieldDef{{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed}, {Name: "region", Type: "TEXT", Permission: contract.FieldAllowed}, {Name: "amount", Type: "INTEGER", Permission: contract.FieldAllowed}},
	}
	defJSON, _ := json.Marshal(def)
	_ = st.CreateRelease(ctx, store.ReleaseRecord{APIID: "cached_orders", ReleaseNo: 1, Environment: "prod", DefinitionJSON: defJSON, DefinitionHash: "h1", CreatedBy: "admin"})
	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "c1", Name: "C1", Kind: "agent", Status: "active"})
	_ = st.UpsertBinding(ctx, store.AccessBindingRecord{ID: "b1", ConsumerID: "c1", APIID: "cached_orders", Environment: "prod", RateLimitPerMin: 100, ApprovedBy: "admin"})

	alice := &store.AccountRecord{ID: "alice", Region: "cn-east", Status: "active"}
	bob := &store.AccountRecord{ID: "bob", Region: "us-west", Status: "active"}

	// Setup writes above enqueue asynchronous invalidation events consumed by the
	// catalog's background goroutine; on a loaded runner one can land between the
	// first populate and the immediately following read and legitimately evict it.
	// Allow bounded time for that queue to drain while still failing hard if the
	// cache never serves a HIT.
	var r1, r2 ConsumeResponse
	for attempt := 0; attempt < 40; attempt++ {
		r1, err = svc.ExecuteConsume(ctx, ConsumeRequest{
			ConsumerOverride: &store.ConsumerRecord{ID: "c1", Status: "active"}, OBOAccountOverride: alice, APIID: "cached_orders", Environment: "prod",
		})
		if err != nil || string(r1.RawData) != `[{"amount":100,"id":1,"region":"cn-east"}]` || !r1.Deprecated {
			t.Fatalf("r1 unexpected: %+v raw=%s err=%v", r1.Meta, string(r1.RawData), err)
		}
		r2, err = svc.ExecuteConsume(ctx, ConsumeRequest{
			ConsumerOverride: &store.ConsumerRecord{ID: "c1", Status: "active"}, OBOAccountOverride: alice, APIID: "cached_orders", Environment: "prod",
		})
		if err == nil && r2.CacheStatus == "HIT" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if r2.CacheStatus != "HIT" || string(r2.RawData) != `[{"amount":100,"id":1,"region":"cn-east"}]` {
		t.Fatalf("r2 expected HIT, got status=%s raw=%s err=%v", r2.CacheStatus, string(r2.RawData), err)
	}
	// Different OBO user MUST miss and receive only us-west data
	rBob, err := svc.ExecuteConsume(ctx, ConsumeRequest{
		ConsumerOverride: &store.ConsumerRecord{ID: "c1", Status: "active"}, OBOAccountOverride: bob, APIID: "cached_orders", Environment: "prod",
	})
	if err != nil || rBob.CacheStatus != "MISS" || string(rBob.RawData) != `[{"amount":200,"id":2,"region":"us-west"}]` {
		t.Fatalf("rBob expected MISS + us-west isolation, got status=%s raw=%s err=%v", rBob.CacheStatus, string(rBob.RawData), err)
	}
	if n := svc.Catalog().PurgeResponses("cached_orders"); n != 2 {
		t.Fatalf("expected 2 cached OBO entries purged, got %d", n)
	}
}

type consumerAuthStore struct {
	store.Store
	lookups int
}

func (s *consumerAuthStore) AccessMutationSeq() uint64 { return 1 }
func (s *consumerAuthStore) AuthenticateConsumerCredential(context.Context, string) (*store.ConsumerRecord, *time.Time, error) {
	s.lookups++
	return &store.ConsumerRecord{ID: "restricted", AllowedCIDRs: []string{"invalid"}}, nil, nil
}

func TestMalformedConsumerNetworkDeniedOnCacheHitAndMiss(t *testing.T) {
	st := &consumerAuthStore{}
	svc := &ExecutionService{catalog: &CompiledCatalog{store: st}}
	req := ConsumeRequest{CredentialToken: "bsql_c_test", ClientIP: "192.0.2.1"}
	if cons, err := svc.AuthorizeConsumer(t.Context(), req.CredentialToken, req.ClientIP); err == nil || cons != nil {
		t.Fatal("discovery must reject invalid allowlist")
	}
	cons, err := svc.resolveConsumerAndCheckCIDR(t.Context(), req)
	if err == nil || cons == nil || cons.ID != "restricted" || st.lookups != 1 {
		t.Fatalf("cached denial must retain audit identity: consumer=%v err=%v lookups=%d", cons, err, st.lookups)
	}
}

type discoveryStore struct{ store.Store }

func (discoveryStore) CatalogMutationSeq() uint64 { return 1 }
func (discoveryStore) AccessMutationSeq() uint64  { return 1 }
func (discoveryStore) ListBindings(context.Context, store.BindingFilter) ([]store.AccessBindingRecord, error) {
	return nil, store.ErrNotFound
}
func (discoveryStore) GetBinding(_ context.Context, consumerID, apiID, env string) (*store.AccessBindingRecord, error) {
	if consumerID != "reader" {
		return nil, nil
	}
	b := &store.AccessBindingRecord{AllowedFields: []string{env}, RateLimitPerMin: 42}
	if apiID == "expired" {
		past := time.Unix(1, 0)
		b.ExpiresAt = &past
	}
	return b, nil
}

func TestDiscoveryProjectsCurrentGrantsPerEnvironment(t *testing.T) {
	c := &CompiledCatalog{store: discoveryStore{}}
	ir := &contract.CapabilityIR{Fields: []contract.FieldDef{{Name: "dev"}, {Name: "prod"}}}
	c.snap.Store(&catalogSnapshot{seq: 1, builtAtNano: time.Now().UnixNano(), routes: []*CompiledRoute{
		{APIID: "orders", Environment: "dev", IR: ir},
		{APIID: "orders", Environment: "prod", IR: ir},
		{APIID: "expired", Environment: "prod", IR: ir},
		{APIID: "uncompiled", Environment: "prod"},
	}})
	for _, tc := range []struct {
		consumer, filter string
		count            int
	}{{"reader", "", 2}, {"reader", " PROD ", 1}, {"other", "", 0}} {
		contracts, err := c.VisibleContracts(t.Context(), tc.consumer, tc.filter)
		if err != nil || len(contracts) != tc.count {
			t.Fatalf("%v: contracts=%v err=%v", tc, contracts, err)
		}
		for _, eff := range contracts {
			if len(eff.EffectiveFields) != 1 || eff.EffectiveFields[0].Name != eff.Environment || eff.RateLimitPerMin != 42 || (tc.filter != "" && eff.Environment != "prod") {
				t.Fatalf("wrong projection for %v: %+v", tc, eff)
			}
		}
	}
}

func TestResponseInvalidationScope(t *testing.T) {
	svc := NewExecutionService(nil, nil, nil, nil, nil)
	t.Cleanup(func() { _ = svc.Close() })
	for _, tc := range []struct {
		event, api string
		remaining  int
	}{
		{"binding.updated", "orders", 1},
		{"release.activated", "orders", 1},
		{"datasource.updated", "", 0},
		{"account.updated", "", 2},
		{"rate_limit.triggered", "orders", 2},
		{"candidate.proposed", "orders", 2},
		{"grant.expiring", "orders", 2},
		{"usage.anomaly", "", 2},
		{"eventbus.overflow", "", 0},
		{"unknown", "", 0},
	} {
		for _, id := range []string{"orders", "users"} {
			svc.Catalog().responses.Put(id, id, ConsumeResponse{}, time.Minute, 0, time.Now())
		}
		svc.Catalog().handleEvent(store.DomainEvent{Type: tc.event, APIID: tc.api})
		if n := svc.Catalog().PurgeResponses(""); n != tc.remaining {
			t.Fatalf("%s left %d entries, want %d", tc.event, n, tc.remaining)
		}
	}
}
