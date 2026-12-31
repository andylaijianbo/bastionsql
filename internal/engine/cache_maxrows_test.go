package engine

import (
	"context"
	"database/sql"
	"encoding/json"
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
)

func TestResponseCacheKeyIncludesEffectiveMaxRows(t *testing.T) {
	k100 := buildResponseCacheKey("api1", "prod", 1, "h1", "p1", "", "", "", true, nil, []string{"id:Allowed:"}, nil, 0, 100, 0)
	k2 := buildResponseCacheKey("api1", "prod", 1, "h1", "p1", "", "", "", true, nil, []string{"id:Allowed:"}, nil, 0, 2, 0)
	if k100 == k2 {
		t.Fatal("cache keys must differ when the effective maxRows differs")
	}
}

// TestResponseCacheHonorsBindingMaxRowsPerRequest checks that a cached
// response filled under one binding's row cap is never served to a binding
// with a smaller cap (and the reverse: a small cached page does not shrink a
// larger binding's result).
func TestResponseCacheHonorsBindingMaxRowsPerRequest(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("engine-cache-secret-32-bytes!!!!"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("engine-cache-hmac-32-bytes-len!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	bizDB, err := sql.Open("sqlite", "file:engine_cache_maxrows_biz?mode=memory&cache=shared")
	if err != nil {
		t.Fatalf("open bizDB: %v", err)
	}
	defer func() { _ = bizDB.Close() }()
	if _, err := bizDB.Exec(`CREATE TABLE items (id INTEGER PRIMARY KEY);
		INSERT INTO items VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10);`); err != nil {
		t.Fatalf("seed: %v", err)
	}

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
			ID: "cached_items", Name: "Cached Items", Kind: contract.KindSQLRead, Method: "GET", Path: "/cached/items", DataSource: "ds1",
			Cache:  &contract.CacheConfig{Enabled: true, TTLSeconds: 60},
			Limits: contract.LimitsConfig{MaxRows: 100},
		},
		SQL:    "SELECT id FROM items ORDER BY id ASC",
		Fields: []contract.FieldDef{{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed}},
	}
	defJSON, _ := json.Marshal(def)
	_ = st.CreateRelease(ctx, store.ReleaseRecord{APIID: "cached_items", ReleaseNo: 1, Environment: "prod", DefinitionJSON: defJSON, DefinitionHash: "h1", CreatedBy: "admin"})
	for id, maxRows := range map[string]int{"wide": 100, "narrow": 2} {
		_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: id, Name: id, Kind: "agent", Status: store.StatusActive})
		_ = st.UpsertBinding(ctx, store.AccessBindingRecord{ID: "b-" + id, ConsumerID: id, APIID: "cached_items", Environment: "prod", RateLimitPerMin: 1000, MaxRowsPerRequest: maxRows, ApprovedBy: "admin"})
	}

	consume := func(consumerID string) ConsumeResponse {
		t.Helper()
		resp, err := svc.ExecuteConsume(ctx, ConsumeRequest{
			ConsumerOverride: &store.ConsumerRecord{ID: consumerID, Status: store.StatusActive}, APIID: "cached_items", Environment: "prod",
		})
		if err != nil {
			t.Fatalf("consume as %s: %v", consumerID, err)
		}
		return resp
	}
	// warm fills the cache as consumerID and returns once a HIT is served:
	// setup writes publish asynchronous invalidation events that may evict
	// the first entry.
	warm := func(consumerID string) ConsumeResponse {
		t.Helper()
		for attempt := 0; attempt < 40; attempt++ {
			consume(consumerID)
			if r := consume(consumerID); r.CacheStatus == "HIT" {
				return r
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatalf("cache never served a HIT for %s", consumerID)
		return ConsumeResponse{}
	}

	if r := warm("wide"); r.Meta.RowCount != 10 {
		t.Fatalf("wide binding: want 10 rows, got %d", r.Meta.RowCount)
	}
	if r := consume("narrow"); r.Meta.RowCount > 2 {
		t.Fatalf("narrow binding got %d rows (cache %s) from the wide binding's cached response", r.Meta.RowCount, r.CacheStatus)
	}

	svc.Catalog().PurgeResponses("cached_items")
	if r := warm("narrow"); r.Meta.RowCount > 2 {
		t.Fatalf("narrow binding: want at most 2 rows, got %d", r.Meta.RowCount)
	}
	if r := consume("wide"); r.Meta.RowCount != 10 {
		t.Fatalf("wide binding got %d rows (cache %s) from the narrow binding's cached response", r.Meta.RowCount, r.CacheStatus)
	}
}
