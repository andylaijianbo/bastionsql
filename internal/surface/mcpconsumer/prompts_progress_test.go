package mcpconsumer_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcpconsumer"
	"github.com/go-chi/chi/v5"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const fixtureSecret = "bsql_c_mcp_prompt_secret"

// slowSQL counts to a large number in a recursive CTE: pure SQLite work that
// runs for tens of seconds unless the query context is cancelled.
const slowSQL = "WITH RECURSIVE cnt(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM cnt WHERE x < 2000000000) SELECT max(x) AS m FROM cnt"

// newConsumerRouter mounts /mcp over an in-memory store with two read APIs
// bound to one consumer: commerce-orders (fast) and slow-count (slowSQL).
func newConsumerRouter(t *testing.T, name string) http.Handler {
	t.Helper()
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("mcp-consumer-secret-32-bytes!!!!"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("mcp-consumer-hmac-32-bytes-len!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	bizDB, err := sql.Open("sqlite", "file:"+name+"?mode=memory&cache=shared")
	if err != nil {
		t.Fatalf("open biz sqlite: %v", err)
	}
	t.Cleanup(func() { _ = bizDB.Close() })
	if _, err := bizDB.Exec(`CREATE TABLE orders (order_id TEXT PRIMARY KEY, status TEXT); INSERT INTO orders VALUES ('ord-1','paid');`); err != nil {
		t.Fatalf("seed: %v", err)
	}
	_ = st.UpsertDatasource(ctx, store.DatasourceRecord{ID: "demo-db", Name: "Demo DB", Dialect: "sqlite", Environment: "prod", Status: "connected"}, store.DatasourceConnection{RawPath: ":memory:"})
	an, _ := sqlast.NewAnalyzer(128, 2)
	dsReg := datasource.NewRegistry(st, datasource.NewNetGuard([]string{"127.0.0.1"}, true))
	dsReg.RegisterSQLiteDB("demo-db", bizDB)
	t.Cleanup(func() { _ = dsReg.Close() })
	execSvc := engine.NewExecutionService(st, executor.NewRegistry(executor.NewSQLReadExecutor(dsReg, an)), nil, nil, []byte("mcp-param-key"))
	t.Cleanup(func() { _ = execSvc.Close() })

	defs := []contract.APIDefinition{{
		API:    contract.APIMeta{ID: "commerce-orders", Name: "Orders", Kind: contract.KindSQLRead, Method: "GET", Path: "/v1/orders", DataSource: "demo-db", Toolset: "commerce"},
		SQL:    "SELECT order_id, status FROM orders WHERE status = :status",
		Params: []params.ParamDef{{Name: "status", Type: "TEXT", Source: "Query", Required: true}},
		Fields: []contract.FieldDef{{Name: "order_id", Type: "TEXT", Permission: contract.FieldAllowed}, {Name: "status", Type: "TEXT", Permission: contract.FieldAllowed}},
	}, {
		API:    contract.APIMeta{ID: "slow-count", Name: "Slow count", Kind: contract.KindSQLRead, Method: "GET", Path: "/v1/slow", DataSource: "demo-db", Limits: contract.LimitsConfig{TimeoutMs: 60_000}},
		SQL:    slowSQL,
		Fields: []contract.FieldDef{{Name: "m", Type: "INTEGER", Permission: contract.FieldAllowed}},
	}}
	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "demo-ai", Name: "AI", Kind: "agent", Status: "active"})
	_ = st.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{ID: "cc-1", ConsumerID: "demo-ai", Name: "k1", Prefix: "bsql_c_mcp", SecretHash: hash.SHA256Hex([]byte(fixtureSecret))})
	for i, def := range defs {
		b, _ := json.Marshal(def)
		if err := st.CreateRelease(ctx, store.ReleaseRecord{APIID: def.API.ID, ReleaseNo: 1, Environment: "prod", DefinitionJSON: b, DefinitionHash: "h" + def.API.ID, CreatedBy: "admin"}); err != nil {
			t.Fatalf("CreateRelease: %v", err)
		}
		var fields []string
		for _, f := range def.Fields {
			fields = append(fields, f.Name)
		}
		_ = st.UpsertBinding(ctx, store.AccessBindingRecord{ID: "b-" + string(rune('1'+i)), ConsumerID: "demo-ai", APIID: def.API.ID, Environment: "prod", AllowedFields: fields, RateLimitPerMin: 600, ApprovedBy: "admin"})
	}
	h := mcpconsumer.NewHandler(execSvc)
	r := chi.NewRouter()
	h.Mount(r)
	return r
}

func connectWith(t *testing.T, url string, opts *mcp.ClientOptions) *mcp.ClientSession {
	return connectVersion(t, url, opts, "")
}

// connectVersion connects with the given protocol version ("" for the SDK's
// latest).
func connectVersion(t *testing.T, url string, opts *mcp.ClientOptions, version string) *mcp.ClientSession {
	t.Helper()
	client := mcp.NewClient(&mcp.Implementation{Name: "bastionsql-test", Version: "test"}, opts)
	session, err := client.Connect(context.Background(), &mcp.StreamableClientTransport{Endpoint: url, HTTPClient: &http.Client{Transport: bearerTransport{token: fixtureSecret}}}, &mcp.ClientSessionOptions{ProtocolVersion: version})
	if err != nil {
		t.Fatalf("connect MCP client: %v", err)
	}
	t.Cleanup(func() { _ = session.Close() })
	return session
}

func promptText(t *testing.T, res *mcp.GetPromptResult) string {
	t.Helper()
	if len(res.Messages) != 1 || res.Messages[0].Role != "user" {
		t.Fatalf("prompt must return one user message: %+v", res.Messages)
	}
	tc, ok := res.Messages[0].Content.(*mcp.TextContent)
	if !ok {
		t.Fatalf("prompt content must be text: %T", res.Messages[0].Content)
	}
	return tc.Text
}

func TestConsumerMCPExploreCatalogPrompt(t *testing.T) {
	ctx := context.Background()
	srv := httptest.NewServer(newConsumerRouter(t, "mcpconsumer_prompt"))
	t.Cleanup(srv.Close)

	for _, mode := range []string{"", "?mode=direct"} {
		session := connectWith(t, srv.URL+"/mcp"+mode, nil)
		caps := session.InitializeResult().Capabilities
		if caps.Prompts == nil || caps.Prompts.ListChanged {
			t.Fatalf("%q: prompts capability must be advertised without listChanged: %+v", mode, caps.Prompts)
		}
		list, err := session.ListPrompts(ctx, &mcp.ListPromptsParams{})
		if err != nil || len(list.Prompts) != 1 || list.Prompts[0].Name != "explore_catalog" {
			t.Fatalf("%q: prompts/list: err=%v prompts=%+v", mode, err, list)
		}
		res, err := session.GetPrompt(ctx, &mcp.GetPromptParams{Name: "explore_catalog", Arguments: map[string]string{"focus": "unpaid  orders", "env": "dev"}})
		if err != nil {
			t.Fatalf("%q: prompts/get: %v", mode, err)
		}
		text := promptText(t, res)
		for _, want := range []string{"Goal: unpaid orders", "Environment: prod", `You asked for "dev"`, "idempotencyKey", "structuredContent.error", "nextCursor"} {
			if !strings.Contains(text, want) {
				t.Fatalf("%q: prompt missing %q:\n%s", mode, want, text)
			}
		}
		direct := mode != ""
		if strings.Contains(text, "bastion_invoke_api") == direct {
			t.Fatalf("%q: progressive prompt must name bastion_invoke_api and direct must not:\n%s", mode, text)
		}
		// Guidance only: no catalog data is embedded.
		if strings.Contains(text, "commerce-orders") || strings.Contains(text, "slow-count") {
			t.Fatalf("%q: prompt must not embed catalog data:\n%s", mode, text)
		}
		if _, err := session.GetPrompt(ctx, &mcp.GetPromptParams{Name: "no_such_prompt"}); err == nil {
			t.Fatalf("%q: unknown prompt must be a protocol error", mode)
		}
	}

	// No arguments: still valid, no goal line.
	session := connectWith(t, srv.URL+"/mcp", nil)
	res, err := session.GetPrompt(ctx, &mcp.GetPromptParams{Name: "explore_catalog"})
	if err != nil || strings.Contains(promptText(t, res), "Goal:") {
		t.Fatalf("prompt without arguments: err=%v", err)
	}

	body := `{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{"name":"explore_catalog"}}`
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/mcp", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated prompts/get status = %d, want 401", resp.StatusCode)
	}
}

type progressLog struct {
	mu    sync.Mutex
	items []*mcp.ProgressNotificationParams
}

func (l *progressLog) handler(_ context.Context, req *mcp.ProgressNotificationClientRequest) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.items = append(l.items, req.Params)
}

func (l *progressLog) snapshot() []*mcp.ProgressNotificationParams {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]*mcp.ProgressNotificationParams(nil), l.items...)
}

// waitFor returns the notifications once n have arrived or 5s have passed:
// the client may dispatch the last one after CallTool returns.
func (l *progressLog) waitFor(n int) []*mcp.ProgressNotificationParams {
	deadline := time.Now().Add(5 * time.Second)
	for {
		got := l.snapshot()
		if len(got) >= n || time.Now().After(deadline) {
			return got
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// progressStages are the stage messages each tool reports, in order.
var progressStages = map[string][]string{
	"bastion_invoke_api":    {"executing", "formatting result", "done"},
	"bastion_discover_apis": {"loading catalog", "done"},
	"bastion_describe_api":  {"loading contract", "done"},
	"commerce_orders":       {"executing", "formatting result", "done"},
}

func checkProgress(t *testing.T, got []*mcp.ProgressNotificationParams, token string, stages []string) {
	t.Helper()
	if len(got) != len(stages) {
		t.Fatalf("want %d progress notifications, got %d", len(stages), len(got))
	}
	last := -1.0
	for i, p := range got {
		if p.ProgressToken != token || p.Progress <= last || (p.Total > 0 && p.Progress > p.Total) || p.Message != stages[i] {
			t.Fatalf("bad progress notification %+v (previous progress %v)", p, last)
		}
		last = p.Progress
	}
}

func TestConsumerMCPProgressNotifications(t *testing.T) {
	ctx := context.Background()
	srv := httptest.NewServer(newConsumerRouter(t, "mcpconsumer_progress"))
	t.Cleanup(srv.Close)

	cases := []struct {
		mode, tool string
		args       map[string]any
	}{
		{"", "bastion_invoke_api", map[string]any{"apiId": "commerce-orders", "params": map[string]any{"status": "paid"}}},
		{"", "bastion_discover_apis", map[string]any{}},
		{"", "bastion_describe_api", map[string]any{"apiId": "commerce-orders"}},
		{"?mode=direct", "commerce_orders", map[string]any{"status": "paid"}},
	}
	for _, tc := range cases {
		log := &progressLog{}
		session := connectWith(t, srv.URL+"/mcp"+tc.mode, &mcp.ClientOptions{ProgressNotificationHandler: log.handler})
		params := &mcp.CallToolParams{Name: tc.tool, Arguments: tc.args}
		params.SetProgressToken("tok-" + tc.tool)
		res, err := session.CallTool(ctx, params)
		if err != nil || res.IsError {
			t.Fatalf("%s: err=%v result=%+v", tc.tool, err, res)
		}
		if b, _ := json.Marshal(res.StructuredContent); !strings.Contains(string(b), "commerce-orders") && !strings.Contains(string(b), "ord-1") {
			t.Fatalf("%s: unexpected structuredContent %s", tc.tool, b)
		}
		checkProgress(t, log.waitFor(len(progressStages[tc.tool])), "tok-"+tc.tool, progressStages[tc.tool])

		// Without a progress token: no notifications.
		log2 := &progressLog{}
		quiet := connectWith(t, srv.URL+"/mcp"+tc.mode, &mcp.ClientOptions{ProgressNotificationHandler: log2.handler})
		if _, err := quiet.CallTool(ctx, &mcp.CallToolParams{Name: tc.tool, Arguments: tc.args}); err != nil {
			t.Fatalf("%s without token: %v", tc.tool, err)
		}
		if n := len(log2.snapshot()); n != 0 {
			t.Fatalf("%s: %d progress notifications without a progress token", tc.tool, n)
		}
	}
}

// TestConsumerMCPResponseContentType pins the wire format: JSON without a
// progress token, an SSE stream (progress, then the response) with one.
func TestConsumerMCPResponseContentType(t *testing.T) {
	srv := httptest.NewServer(newConsumerRouter(t, "mcpconsumer_ctype"))
	t.Cleanup(srv.Close)
	post := func(meta string) (string, string) {
		body := `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{` + meta + `"name":"bastion_discover_apis","arguments":{}}}`
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/mcp", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+fixtureSecret)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set("Mcp-Protocol-Version", "2025-06-18")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		var b bytes.Buffer
		_, _ = b.ReadFrom(resp.Body)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status %d: %s", resp.StatusCode, b.String())
		}
		return resp.Header.Get("Content-Type"), b.String()
	}
	if ct, body := post(""); !strings.HasPrefix(ct, "application/json") || strings.Contains(body, "notifications/progress") {
		t.Fatalf("no token: Content-Type %q body %s", ct, body)
	}
	ct, body := post(`"_meta":{"progressToken":42},`)
	if !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("with token: Content-Type %q, want text/event-stream", ct)
	}
	first, final := strings.Index(body, `"notifications/progress"`), strings.Index(body, `"id":7`)
	if first < 0 || final < first || !strings.Contains(body, `"progressToken":42`) {
		t.Fatalf("with token: want progress notifications before the response:\n%s", body)
	}
}

// TestConsumerMCPCancellationStopsQuery cancels a slow invoke from the client
// and checks that the call returns at once, that the server-side handler (and
// so the SQLite query) stops instead of running to completion, and that the
// next call works. Before 2026-07-28 the SDK does not tie the handler to the
// HTTP request; mcptransport does.
func TestConsumerMCPCancellationStopsQuery(t *testing.T) {
	router := newConsumerRouter(t, "mcpconsumer_cancel")
	var mu sync.Mutex
	var slowServed time.Time
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(r.Body)
		r.Body = readCloser{bytes.NewReader(buf.Bytes())}
		router.ServeHTTP(w, r)
		if strings.Contains(buf.String(), `"slow-count"`) {
			mu.Lock()
			slowServed = time.Now()
			mu.Unlock()
		}
	}))
	t.Cleanup(srv.Close)

	type run struct {
		version   string
		withToken bool
	}
	var runs []run
	for _, v := range []string{"2026-07-28", "2025-11-25", "2025-06-18"} {
		runs = append(runs, run{v, false}, run{v, true})
	}
	for _, rc := range runs {
		withToken := rc.withToken
		mu.Lock()
		slowServed = time.Time{}
		mu.Unlock()
		started := make(chan struct{}, 4)
		session := connectVersion(t, srv.URL+"/mcp", &mcp.ClientOptions{ProgressNotificationHandler: func(context.Context, *mcp.ProgressNotificationClientRequest) {
			started <- struct{}{}
		}}, rc.version)
		if got := session.InitializeResult().ProtocolVersion; got != rc.version {
			t.Fatalf("negotiated protocol %q, want %q", got, rc.version)
		}
		ctx, cancel := context.WithCancel(context.Background())
		params := &mcp.CallToolParams{Name: "bastion_invoke_api", Arguments: map[string]any{"apiId": "slow-count"}}
		if withToken {
			params.SetProgressToken("slow")
		}
		done := make(chan error, 1)
		go func() {
			_, err := session.CallTool(ctx, params)
			done <- err
		}()
		if withToken {
			select {
			case <-started:
			case <-time.After(10 * time.Second):
				t.Fatal("no progress notification before cancelling")
			}
		}
		time.Sleep(300 * time.Millisecond)
		cancelAt := time.Now()
		cancel()
		select {
		case err := <-done:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("%s token=%v: cancelled call returned %v, want context.Canceled", rc.version, withToken, err)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("%s token=%v: cancelled call did not return", rc.version, withToken)
		}
		// Uncancelled, slowSQL runs for well over 20s.
		deadline := time.Now().Add(10 * time.Second)
		for {
			mu.Lock()
			served := slowServed
			mu.Unlock()
			if !served.IsZero() {
				if d := served.Sub(cancelAt); d > 5*time.Second {
					t.Fatalf("%s token=%v: server handler ran %v after cancel", rc.version, withToken, d)
				}
				t.Logf("%s token=%v: server handler stopped %v after client cancel", rc.version, withToken, served.Sub(cancelAt).Round(time.Millisecond))
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s token=%v: server handler still running 10s after cancel; the query was not cancelled", rc.version, withToken)
			}
			time.Sleep(20 * time.Millisecond)
		}

		res, err := session.CallTool(context.Background(), &mcp.CallToolParams{Name: "bastion_invoke_api", Arguments: map[string]any{"apiId": "commerce-orders", "params": map[string]any{"status": "paid"}}})
		if err != nil || res.IsError {
			t.Fatalf("%s token=%v: call after cancel: err=%v result=%+v", rc.version, withToken, err, res)
		}
	}
}

type readCloser struct{ *bytes.Reader }

func (readCloser) Close() error { return nil }
