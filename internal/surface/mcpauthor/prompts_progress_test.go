package mcpauthor

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/go-chi/chi/v5"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const authorFixtureToken = "bsql_a_mcpprompt_test_01"

// newAuthorServer serves /mcp-author with a real execution service over an
// in-memory SQLite datasource "demo-db", for one author account. wrap, when
// set, wraps the router.
func newAuthorServer(t *testing.T, name string, wrap ...func(http.Handler) http.Handler) *httptest.Server {
	t.Helper()
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:"+name+"?mode=memory&cache=shared", migrations.FS, kr, []byte("mcpa-hmac-test-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	_ = st.UpsertAccount(ctx, store.AccountRecord{ID: "author-1", Name: "Author", Kind: "human", Roles: []string{rbac.RoleAuthor}, Status: "active"})
	if err := st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_1", AccountID: "author-1", Name: "cli", Prefix: authorFixtureToken[:12], TokenHash: hash.SHA256Hex([]byte(authorFixtureToken))}); err != nil {
		t.Fatalf("CreateAuthorToken: %v", err)
	}
	bizDB, err := sql.Open("sqlite", "file:"+name+"_biz?mode=memory&cache=shared")
	if err != nil {
		t.Fatalf("open biz sqlite: %v", err)
	}
	t.Cleanup(func() { _ = bizDB.Close() })
	_ = st.UpsertDatasource(ctx, store.DatasourceRecord{ID: "demo-db", Name: "Demo DB", Dialect: "sqlite", Environment: "dev", Status: "connected"}, store.DatasourceConnection{RawPath: ":memory:"})
	an, _ := sqlast.NewAnalyzer(128, 2)
	dsReg := datasource.NewRegistry(st, datasource.NewNetGuard([]string{"127.0.0.1"}, true))
	dsReg.RegisterSQLiteDB("demo-db", bizDB)
	t.Cleanup(func() { _ = dsReg.Close() })
	execSvc := engine.NewExecutionService(st, executor.NewRegistry(executor.NewSQLReadExecutor(dsReg, an)), nil, nil, []byte("mcp-param-key"))
	t.Cleanup(func() { _ = execSvc.Close() })

	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	r := chi.NewRouter()
	NewHandler(st, gov, execSvc, dsReg).Mount(r)
	var h http.Handler = r
	for _, w := range wrap {
		h = w(h)
	}
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return srv
}

func connectAuthorWith(t *testing.T, url string, opts *mcp.ClientOptions, version string) *mcp.ClientSession {
	t.Helper()
	client := mcp.NewClient(&mcp.Implementation{Name: "bastionsql-test", Version: "test"}, opts)
	session, err := client.Connect(context.Background(), &mcp.StreamableClientTransport{
		Endpoint: url + "/mcp-author", HTTPClient: &http.Client{Transport: bearerTransport{token: authorFixtureToken}},
	}, &mcp.ClientSessionOptions{ProtocolVersion: version})
	if err != nil {
		t.Fatalf("connect MCP client: %v", err)
	}
	t.Cleanup(func() { _ = session.Close() })
	return session
}

func TestMCPAuthorDraftPrompt(t *testing.T) {
	ctx := context.Background()
	srv := newAuthorServer(t, "mcpauthor_prompt")
	session := connectAuthorWith(t, srv.URL, nil, "")

	if caps := session.InitializeResult().Capabilities; caps.Prompts == nil || caps.Prompts.ListChanged || caps.Resources != nil {
		t.Fatalf("author server must advertise prompts (no listChanged) and no resources: %+v", caps)
	}
	list, err := session.ListPrompts(ctx, &mcp.ListPromptsParams{})
	if err != nil || len(list.Prompts) != 1 || list.Prompts[0].Name != "draft_api_from_table" {
		t.Fatalf("prompts/list: err=%v prompts=%+v", err, list)
	}
	for _, a := range list.Prompts[0].Arguments {
		if a.Required {
			t.Fatalf("argument %q must be optional", a.Name)
		}
	}

	res, err := session.GetPrompt(ctx, &mcp.GetPromptParams{Name: "draft_api_from_table", Arguments: map[string]string{"datasourceId": "demo-db", "table": "orders", "apiId": "commerce-orders", "env": "test"}})
	if err != nil || len(res.Messages) != 1 {
		t.Fatalf("prompts/get: err=%v res=%+v", err, res)
	}
	text := res.Messages[0].Content.(*mcp.TextContent).Text
	steps := []string{"bastion_author_introspect_schema", "bastion_author_save_draft", "bastion_author_debug_run", "bastion_author_propose_candidate", "bastion_author_run_acceptance"}
	for _, want := range append([]string{"cannot approve, activate or roll back", `"datasourceId": "demo-db"`, `"apiId": "commerce-orders"`, "FROM orders WHERE status = :status", `"env": "test"`}, steps...) {
		if !strings.Contains(text, want) {
			t.Fatalf("prompt missing %q:\n%s", want, text)
		}
	}
	last := -1
	for _, s := range steps {
		i := strings.Index(text, s)
		if i < last {
			t.Fatalf("workflow steps out of order at %s:\n%s", s, text)
		}
		last = i
	}

	// No arguments: start from list_datasources, default env dev.
	res, err = session.GetPrompt(ctx, &mcp.GetPromptParams{Name: "draft_api_from_table"})
	if err != nil {
		t.Fatalf("prompts/get without arguments: %v", err)
	}
	if text := res.Messages[0].Content.(*mcp.TextContent).Text; !strings.Contains(text, "1. Call bastion_author_list_datasources") || !strings.Contains(text, `"env": "dev"`) {
		t.Fatalf("prompt without arguments:\n%s", text)
	}
	if _, err := session.GetPrompt(ctx, &mcp.GetPromptParams{Name: "approve_candidate"}); err == nil {
		t.Fatal("unknown prompt must be a protocol error")
	}

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/mcp-author", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"prompts/list"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated prompts/list status = %d, want 401", resp.StatusCode)
	}
}

func slowDefinition() map[string]any {
	return map[string]any{
		"api":    map[string]any{"id": "slow-count", "name": "Slow", "kind": "sql-read", "method": "GET", "path": "/v1/slow", "dataSource": "demo-db", "limits": map[string]any{"timeoutMs": 60000}},
		"sql":    "WITH RECURSIVE cnt(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM cnt WHERE x < 2000000000) SELECT max(x) AS m FROM cnt",
		"fields": []map[string]any{{"name": "m", "type": "INTEGER", "permission": "Allowed"}},
	}
}

func TestMCPAuthorProgressNotifications(t *testing.T) {
	ctx := context.Background()
	srv := newAuthorServer(t, "mcpauthor_progress")
	var mu sync.Mutex
	var got []*mcp.ProgressNotificationParams
	session := connectAuthorWith(t, srv.URL, &mcp.ClientOptions{ProgressNotificationHandler: func(_ context.Context, req *mcp.ProgressNotificationClientRequest) {
		mu.Lock()
		got = append(got, req.Params)
		mu.Unlock()
	}}, "")

	fastDef := map[string]any{
		"api":    map[string]any{"id": "one", "name": "One", "kind": "sql-read", "method": "GET", "path": "/v1/one", "dataSource": "demo-db"},
		"sql":    "SELECT 1 AS ok",
		"fields": []map[string]any{{"name": "ok", "type": "INTEGER", "permission": "Allowed"}},
	}
	for _, tc := range []struct {
		tool string
		args map[string]any
	}{
		{"bastion_author_list_datasources", map[string]any{}},
		{"bastion_author_introspect_schema", map[string]any{"datasourceId": "demo-db"}},
		{"bastion_author_debug_run", map[string]any{"apiId": "one", "definition": fastDef}},
	} {
		mu.Lock()
		got = nil
		mu.Unlock()
		params := &mcp.CallToolParams{Name: tc.tool, Arguments: tc.args}
		params.SetProgressToken(tc.tool)
		res, err := session.CallTool(ctx, params)
		if err != nil || res.IsError {
			t.Fatalf("%s: err=%v result=%s", tc.tool, err, resultText(res))
		}
		// The client may dispatch the last notification after CallTool returns.
		var notes []*mcp.ProgressNotificationParams
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			mu.Lock()
			notes = append([]*mcp.ProgressNotificationParams(nil), got...)
			mu.Unlock()
			if len(notes) >= 3 || time.Now().After(deadline) {
				break
			}
		}
		if len(notes) != 3 {
			t.Fatalf("%s: want 3 progress notifications, got %d", tc.tool, len(notes))
		}
		for i, p := range notes {
			if p.ProgressToken != tc.tool || p.Progress != float64(i+1) || p.Total != 3 || p.Message == "" {
				t.Fatalf("%s: bad notification %d: %+v", tc.tool, i, p)
			}
		}
	}
}

// TestMCPAuthorDebugRunCancellation cancels a slow debug_run on each protocol
// version and checks the call returns promptly, the server-side handler (and
// so the query) stops, and the session still works.
func TestMCPAuthorDebugRunCancellation(t *testing.T) {
	served := make(chan time.Time, 8)
	srv := newAuthorServer(t, "mcpauthor_cancel", func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			r.Body = io.NopCloser(bytes.NewReader(body))
			next.ServeHTTP(w, r)
			if bytes.Contains(body, []byte(`"slow-count"`)) {
				served <- time.Now()
			}
		})
	})
	for _, version := range []string{"2026-07-28", "2025-11-25", "2025-06-18"} {
		started := make(chan struct{}, 4)
		session := connectAuthorWith(t, srv.URL, &mcp.ClientOptions{ProgressNotificationHandler: func(context.Context, *mcp.ProgressNotificationClientRequest) {
			started <- struct{}{}
		}}, version)
		ctx, cancel := context.WithCancel(context.Background())
		params := &mcp.CallToolParams{Name: "bastion_author_debug_run", Arguments: map[string]any{"apiId": "slow-count", "definition": slowDefinition()}}
		params.SetProgressToken("slow")
		done := make(chan error, 1)
		go func() {
			_, err := session.CallTool(ctx, params)
			done <- err
		}()
		for range 2 { // "started", then "running debug query"
			select {
			case <-started:
			case <-time.After(10 * time.Second):
				t.Fatalf("%s: no progress before cancelling", version)
			}
		}
		time.Sleep(200 * time.Millisecond)
		cancelAt := time.Now()
		cancel()
		select {
		case err := <-done:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("%s: cancelled debug_run returned %v", version, err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s: cancelled debug_run did not return", version)
		}
		// Uncancelled, the query runs for well over 20s.
		select {
		case at := <-served:
			if d := at.Sub(cancelAt); d > 5*time.Second {
				t.Fatalf("%s: server handler ran %v after cancel", version, d)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("%s: server handler still running 10s after cancel", version)
		}
		followCtx, followCancel := context.WithTimeout(context.Background(), 10*time.Second)
		res, err := session.CallTool(followCtx, &mcp.CallToolParams{Name: "bastion_author_introspect_schema", Arguments: map[string]any{"datasourceId": "demo-db"}})
		followCancel()
		if err != nil || res.IsError {
			t.Fatalf("%s: call after cancel: err=%v", version, err)
		}
	}
}
