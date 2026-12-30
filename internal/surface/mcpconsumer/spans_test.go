package mcpconsumer_test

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

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcpconsumer"
	"github.com/go-chi/chi/v5"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type otlpSpan struct {
	TraceID      string `json:"traceId"`
	SpanID       string `json:"spanId"`
	ParentSpanID string `json:"parentSpanId"`
	Name         string `json:"name"`
	Kind         int    `json:"kind"`
	Status       struct {
		Code int `json:"code"`
	} `json:"status"`
	Attributes []struct {
		Key   string         `json:"key"`
		Value map[string]any `json:"value"`
	} `json:"attributes"`
}

func (s otlpSpan) attr(key string) any {
	for _, a := range s.Attributes {
		if a.Key == key {
			for _, v := range a.Value {
				return v
			}
		}
	}
	return nil
}

// otlpSink is a fake OTLP/HTTP JSON collector.
type otlpSink struct {
	mu    sync.Mutex
	spans []otlpSpan
}

func (s *otlpSink) ServeHTTP(_ http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var doc struct {
		ResourceSpans []struct {
			ScopeSpans []struct {
				Spans []otlpSpan `json:"spans"`
			} `json:"scopeSpans"`
		} `json:"resourceSpans"`
	}
	_ = json.Unmarshal(body, &doc)
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, rs := range doc.ResourceSpans {
		for _, ss := range rs.ScopeSpans {
			s.spans = append(s.spans, ss.Spans...)
		}
	}
}

func TestConsumerMCPToolCallEmitsChildSpanChain(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("mcp-consumer-secret-32-bytes!!!!"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("mcp-consumer-hmac-32-bytes-len!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	bizDB, err := sql.Open("sqlite", "file:mcpconsumer_spans?mode=memory&cache=shared")
	if err != nil {
		t.Fatalf("open biz sqlite: %v", err)
	}
	t.Cleanup(func() { _ = bizDB.Close() })
	_, _ = bizDB.Exec(`CREATE TABLE orders (order_id TEXT PRIMARY KEY, status TEXT); INSERT INTO orders VALUES ('ord-1','paid');`)
	_ = st.UpsertDatasource(ctx, store.DatasourceRecord{ID: "demo-db", Name: "Demo DB", Dialect: "sqlite", Environment: "prod", Status: "connected"}, store.DatasourceConnection{RawPath: ":memory:"})

	an, _ := sqlast.NewAnalyzer(128, 2)
	dsReg := datasource.NewRegistry(st, datasource.NewNetGuard([]string{"127.0.0.1"}, true))
	dsReg.RegisterSQLiteDB("demo-db", bizDB)
	t.Cleanup(func() { _ = dsReg.Close() })
	execSvc := engine.NewExecutionService(st, executor.NewRegistry(executor.NewSQLReadExecutor(dsReg, an)), nil, nil, []byte("mcp-param-key"))
	t.Cleanup(func() { _ = execSvc.Close() })

	def := contract.APIDefinition{
		API:    contract.APIMeta{ID: "commerce-orders", Name: "Orders", Kind: contract.KindSQLRead, Method: "GET", Path: "/v1/orders", DataSource: "demo-db", Toolset: "commerce"},
		SQL:    "SELECT order_id, status FROM orders WHERE status = :status",
		Params: []params.ParamDef{{Name: "status", Type: "TEXT", Source: "Query", Required: true}},
		Fields: []contract.FieldDef{{Name: "order_id", Type: "TEXT", Permission: contract.FieldAllowed}, {Name: "status", Type: "TEXT", Permission: contract.FieldAllowed}},
	}
	defBytes, _ := json.Marshal(def)
	_ = st.CreateRelease(ctx, store.ReleaseRecord{APIID: "commerce-orders", ReleaseNo: 1, Environment: "prod", DefinitionJSON: defBytes, DefinitionHash: "h1", CreatedBy: "admin"})
	secret := "bsql_c_mcp_spans_secret"
	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "demo-ai", Name: "AI", Kind: "agent", Status: "active"})
	_ = st.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{ID: "cc-1", ConsumerID: "demo-ai", Name: "k1", Prefix: "bsql_c_mcp", SecretHash: hash.SHA256Hex([]byte(secret))})
	_ = st.UpsertBinding(ctx, store.AccessBindingRecord{ID: "b-1", ConsumerID: "demo-ai", APIID: "commerce-orders", Environment: "prod", AllowedFields: []string{"order_id", "status"}, RateLimitPerMin: 120, ApprovedBy: "admin"})

	sink := &otlpSink{}
	collector := httptest.NewServer(sink)
	t.Cleanup(collector.Close)
	exp := observability.NewExporter(collector.URL)

	r := chi.NewRouter()
	r.Use(observability.Middleware(exp))
	mcpconsumer.NewHandler(execSvc).Mount(r)

	session := connectMCP(t, r, secret, "")
	res, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "bastion_invoke_api", Arguments: map[string]any{"apiId": "commerce-orders", "params": map[string]any{"status": "paid"}}})
	if err != nil || res.IsError {
		t.Fatalf("bastion_invoke_api: err=%v result=%+v", err, res)
	}
	errRes, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "bastion_invoke_api", Arguments: map[string]any{"apiId": "commerce-orders"}})
	if err != nil || !errRes.IsError {
		t.Fatalf("missing param must be a tool error: err=%v result=%+v", err, errRes)
	}
	direct := connectMCP(t, r, secret, "?mode=direct")
	dTools, err := direct.ListTools(ctx, &mcp.ListToolsParams{})
	if err != nil || len(dTools.Tools) != 1 {
		t.Fatalf("direct tools/list: err=%v tools=%+v", err, dTools)
	}
	directName := dTools.Tools[0].Name
	if dres, err := direct.CallTool(ctx, &mcp.CallToolParams{Name: directName, Arguments: map[string]any{"status": "paid"}}); err != nil || dres.IsError {
		t.Fatalf("direct tool call: err=%v result=%+v", err, dres)
	}
	_ = exp.Close()

	sink.mu.Lock()
	spans := append([]otlpSpan(nil), sink.spans...)
	sink.mu.Unlock()
	byID := map[string]otlpSpan{}
	for _, s := range spans {
		byID[s.SpanID] = s
		for _, a := range s.Attributes {
			if v, _ := a.Value["stringValue"].(string); strings.Contains(v, "SELECT") || strings.Contains(v, "paid") {
				t.Fatalf("span %q attribute %s leaks SQL or a parameter value: %q", s.Name, a.Key, v)
			}
		}
	}

	// checkChain asserts datasource.call -> mcp.tool <tool> -> POST /mcp for
	// one successful call, with sql.analyze as a sibling of datasource.call.
	checkChain := func(tool string) {
		t.Helper()
		var found bool
		for _, call := range spans {
			if call.Name != "datasource.call" {
				continue
			}
			toolSpan, ok := byID[call.ParentSpanID]
			if !ok || toolSpan.Name != "mcp.tool "+tool {
				continue
			}
			server, ok := byID[toolSpan.ParentSpanID]
			if !ok || server.Name != "POST /mcp" || server.Kind != observability.SpanKindServer {
				t.Fatalf("%s span parent = %+v, want the POST /mcp server span", toolSpan.Name, server)
			}
			if call.TraceID != server.TraceID || toolSpan.TraceID != server.TraceID {
				t.Fatalf("trace IDs differ across the chain: %s / %s / %s", server.TraceID, toolSpan.TraceID, call.TraceID)
			}
			if call.Kind != observability.SpanKindInternal || toolSpan.Kind != observability.SpanKindInternal || toolSpan.Status.Code != 1 || call.Status.Code != 1 {
				t.Fatalf("child spans must be internal and OK: tool=%+v call=%+v", toolSpan, call)
			}
			if call.attr("bastion.datasource.id") != "demo-db" || call.attr("db.system") != "sqlite" || call.attr("db.row_count") != float64(1) {
				t.Fatalf("datasource.call attributes = %+v", call.Attributes)
			}
			if toolSpan.attr("mcp.tool.name") != tool || toolSpan.attr("mcp.surface") != "consumer" {
				t.Fatalf("mcp.tool attributes = %+v", toolSpan.Attributes)
			}
			var analyzed bool
			for _, a := range spans {
				if a.Name == "sql.analyze" && a.ParentSpanID == toolSpan.SpanID {
					analyzed = a.attr("bastion.sql.kind") == "read" && a.attr("db.system") == "sqlite" && a.Status.Code == 1
				}
			}
			if !analyzed {
				t.Fatalf("no OK sql.analyze span under %s", toolSpan.Name)
			}
			found = true
		}
		if !found {
			t.Fatalf("no datasource.call span under mcp.tool %s; spans: %+v", tool, spans)
		}
	}
	checkChain("bastion_invoke_api")
	checkChain(directName)

	var failed bool
	for _, s := range spans {
		if s.Name == "mcp.tool bastion_invoke_api" && s.Status.Code == 2 {
			failed = s.attr(observability.AttrErrorCode) == "BASTION_VALIDATION_FAILED"
		}
	}
	if !failed {
		t.Fatal("the failed tool call must export an error span with bastion.error.code")
	}
}
