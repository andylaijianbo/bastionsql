package datasource

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func TestExecuteReadOnlyEmitsDatasourceCallSpan(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("span-test-master"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("span-test-hmac"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()
	bizDB, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = bizDB.Close() }()
	if _, err := bizDB.Exec(`CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1), (2);`); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{ID: "ds-span", Name: "S", Dialect: "sqlite", Environment: "dev", Status: "healthy"}, store.DatasourceConnection{RawPath: ":memory:"}); err != nil {
		t.Fatal(err)
	}
	reg := NewRegistry(st, nil)
	reg.RegisterSQLiteDB("ds-span", bizDB)
	defer func() { _ = reg.Close() }()

	var mu sync.Mutex
	var bodies []string
	collector := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		bodies = append(bodies, string(b))
		mu.Unlock()
	}))
	defer collector.Close()
	exp := observability.NewExporter(collector.URL)

	var okErr, badErr error
	observability.Middleware(exp)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, okErr = reg.ExecuteReadOnly(r.Context(), "ds-span", "SELECT id FROM t WHERE id > ?", []any{0}, 0, 10)
		_, badErr = reg.ExecuteReadOnly(r.Context(), "ds-missing", "SELECT 1", nil, 0, 10)
		w.WriteHeader(http.StatusOK)
	})).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/svc/x", nil))
	_ = exp.Close()
	if okErr != nil || badErr == nil {
		t.Fatalf("ok=%v bad=%v", okErr, badErr)
	}

	type span struct {
		Name, SpanID, ParentSpanID string
		Status                     struct{ Code int }
		Attributes                 []struct {
			Key   string
			Value map[string]any
		}
	}
	var spans []span
	for _, body := range bodies {
		if strings.Contains(body, "SELECT") {
			t.Fatalf("exported spans contain SQL text: %s", body)
		}
		var doc struct {
			ResourceSpans []struct{ ScopeSpans []struct{ Spans []span } }
		}
		_ = json.Unmarshal([]byte(body), &doc)
		for _, rs := range doc.ResourceSpans {
			for _, ss := range rs.ScopeSpans {
				spans = append(spans, ss.Spans...)
			}
		}
	}
	attrs := func(s span) map[string]any {
		out := map[string]any{}
		for _, a := range s.Attributes {
			for _, v := range a.Value {
				out[a.Key] = v
			}
		}
		return out
	}
	var server span
	var calls []span
	for _, s := range spans {
		switch s.Name {
		case "GET /svc/x":
			server = s
		case "datasource.call":
			calls = append(calls, s)
		}
	}
	if server.SpanID == "" || len(calls) != 2 {
		t.Fatalf("spans = %+v", spans)
	}
	for _, c := range calls {
		a := attrs(c)
		if c.ParentSpanID != server.SpanID || a["bastion.db.operation"] != "read" {
			t.Fatalf("datasource.call = %+v", c)
		}
		switch a["bastion.datasource.id"] {
		case "ds-span":
			if c.Status.Code != 1 || a["db.system"] != "sqlite" || a["db.row_count"] != float64(2) {
				t.Fatalf("successful call span attrs = %v status %d", a, c.Status.Code)
			}
		case "ds-missing":
			be, _ := berr.AsBastionError(badErr)
			if c.Status.Code != 2 || a[observability.AttrErrorCode] != be.Code {
				t.Fatalf("failed call span attrs = %v status %d, want code %s", a, c.Status.Code, be.Code)
			}
		default:
			t.Fatalf("unexpected datasource id: %v", a)
		}
	}
}
