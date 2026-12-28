package mcpauthor

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/internal/governance"
	"github.com/andylaijianbo/bastionsql/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/internal/kernel/authn"
	berr "github.com/andylaijianbo/bastionsql/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/andylaijianbo/bastionsql/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/internal/store/sqlite"
	"github.com/andylaijianbo/bastionsql/internal/surface/mcptransport"
	"github.com/go-chi/chi/v5"
)

func TestMCPAuthorToolAllowlistAndForbiddenLifecycle(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:mcpauthor_test?mode=memory&cache=shared", migrations.FS, kr, []byte("mcpa-hmac-test-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	if err := st.UpsertAccount(ctx, store.AccountRecord{ID: "author-1", Name: "Author", Kind: "human", Roles: []string{rbac.RoleAuthor}, Status: "active"}); err != nil {
		t.Fatalf("UpsertAccount: %v", err)
	}
	tok := "bsql_a_mcpauthor_test_01"
	if err := st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_1", AccountID: "author-1", Name: "cli", Prefix: tok[:12], TokenHash: hash.SHA256Hex([]byte(tok))}); err != nil {
		t.Fatalf("CreateAuthorToken: %v", err)
	}

	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	h := NewHandler(st, gov, nil, nil)
	r := chi.NewRouter()
	h.Mount(r)

	callRPC := func(bearer string, payload map[string]any) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(payload)
		req := httptest.NewRequest(http.MethodPost, "/mcp-author", bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+bearer)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		return rec
	}

	// Consumer token must be rejected, with the same JSON-RPC code as /mcp
	rec := callRPC("bsql_c_not_author", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("consumer token status = %d, want 403", rec.Code)
	}
	if errCode, dataCode, _ := decodeRPCError(t, rec.Body.Bytes()); errCode != -32001 || dataCode != berr.CodeForbidden {
		t.Fatalf("consumer token error code/data.code = %d/%q, want -32001/%s", errCode, dataCode, berr.CodeForbidden)
	}

	// tools/list returns exactly the 6 safe authoring tools
	rec = callRPC(tok, map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
	if rec.Code != http.StatusOK {
		t.Fatalf("tools/list status = %d", rec.Code)
	}
	var listResp struct {
		Result struct {
			Tools []struct {
				Name string `json:"name"`
			} `json:"tools"`
		} `json:"result"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &listResp)
	if len(listResp.Result.Tools) != 6 {
		t.Fatalf("expected 6 authoring tools, got %d (%+v)", len(listResp.Result.Tools), listResp.Result.Tools)
	}

	// Forbidden lifecycle tool calls must return BASTION_FORBIDDEN
	for _, forbidden := range []string{"approve_candidate", "activate_candidate", "rollback_release"} {
		rec = callRPC(tok, map[string]any{"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": map[string]any{"name": forbidden, "arguments": map[string]any{}}})
		if !strings.Contains(rec.Body.String(), "BASTION_FORBIDDEN") {
			t.Fatalf("expected BASTION_FORBIDDEN for %q, got %s", forbidden, rec.Body.String())
		}
	}

	// Viewer cannot execute debug_run or introspect_schema
	_ = st.UpsertAccount(ctx, store.AccountRecord{ID: "viewer-1", Name: "Viewer", Kind: "human", Roles: []string{rbac.RoleViewer}, Status: "active"})
	vTok := "bsql_a_mcpviewer_test_01"
	_ = st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_v1", AccountID: "viewer-1", Name: "cli", Prefix: vTok[:12], TokenHash: hash.SHA256Hex([]byte(vTok))})
	for _, tool := range []string{"bastion_author_debug_run", "bastion_author_introspect_schema"} {
		rec = callRPC(vTok, map[string]any{"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": map[string]any{"name": tool, "arguments": map[string]any{"datasourceId": "demo"}}})
		if !strings.Contains(rec.Body.String(), "BASTION_FORBIDDEN") {
			t.Fatalf("expected BASTION_FORBIDDEN for viewer calling %q, got %s", tool, rec.Body.String())
		}
	}
}

// failingDatasourceStore makes datasource listing fail with a raw store error,
// as a store outage would; everything else delegates.
type failingDatasourceStore struct {
	store.Store
	err error
}

func (s failingDatasourceStore) ListDatasources(context.Context) ([]store.DatasourceRecord, error) {
	return nil, s.err
}

func TestMCPAuthorToolErrorHidesStoreError(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:mcpauthor_tool_err_test?mode=memory&cache=shared", migrations.FS, kr, []byte("mcpa-hmac-test-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	const rawErrText = "sqlite3: database is locked: author-store-detail"
	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	failStore := failingDatasourceStore{Store: st, err: errors.New(rawErrText)}
	gov := governance.NewService(failStore, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	h := NewHandler(failStore, gov, nil, nil)
	actor := &store.AccountRecord{ID: "author-1", Name: "Author", Kind: "human", Roles: []string{rbac.RoleAuthor}, Status: store.StatusActive}
	resp := h.handleRPC(ctx, actor, mcptransport.Request{JSONRPC: "2.0", ID: 1, Method: "tools/call", Params: map[string]any{"name": "bastion_author_list_datasources", "arguments": map[string]any{}}})

	body, err := json.Marshal(resp)
	if err != nil {
		t.Fatalf("marshal response: %v", err)
	}
	for _, leaked := range []string{rawErrText, "database is locked", "author-store-detail"} {
		if strings.Contains(string(body), leaked) {
			t.Fatalf("tools/call leaked %q into the tool result: %s", leaked, body)
		}
	}
	result, ok := resp.Result.(map[string]any)
	if !ok || result["isError"] != true {
		t.Fatalf("expected an isError tool result, got %s", body)
	}
	content, _ := result["content"].([]map[string]any)
	if len(content) == 0 {
		t.Fatalf("expected content in the tool result, got %s", body)
	}
	text, _ := content[0]["text"].(string)
	if !strings.Contains(text, "BASTION_EXECUTION_FAILED") || !strings.Contains(text, "Internal server error") {
		t.Fatalf("expected the generic internal error, got %q", text)
	}
	if !strings.Contains(logs.String(), rawErrText) {
		t.Fatalf("server log should carry the store error, got: %s", logs.String())
	}
}

// decodeRPCError extracts the JSON-RPC error code, error.data.code, and
// error.data.traceId.
func decodeRPCError(t *testing.T, body []byte) (int, string, string) {
	t.Helper()
	var payload struct {
		Error *struct {
			Code int `json:"code"`
			Data struct {
				Code    string `json:"code"`
				TraceID string `json:"traceId"`
			} `json:"data"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &payload); err != nil || payload.Error == nil {
		t.Fatalf("expected a JSON-RPC error body, got %q (err=%v)", body, err)
	}
	return payload.Error.Code, payload.Error.Data.Code, payload.Error.Data.TraceID
}

// authorAuthStore overrides the author token lookup to simulate an inactive
// account or a store outage.
type authorAuthStore struct {
	store.Store
	acc *store.AccountRecord
	err error
}

func (s authorAuthStore) AuthenticateAuthorByTokenHash(context.Context, string) (*store.AccountRecord, error) {
	return s.acc, s.err
}

func TestMCPAuthorAuthFailureMapping(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:mcpauthor_auth_test?mode=memory&cache=shared", migrations.FS, kr, []byte("mcpa-hmac-test-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.UpsertAccount(ctx, store.AccountRecord{ID: "author-1", Name: "Author", Kind: "human", Roles: []string{rbac.RoleAuthor}, Status: store.StatusActive}); err != nil {
		t.Fatalf("UpsertAccount: %v", err)
	}
	tok := "bsql_a_mcpauthor_auth_01"
	if err := st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_auth", AccountID: "author-1", Name: "cli", Prefix: tok[:12], TokenHash: authn.HashToken(tok)}); err != nil {
		t.Fatalf("CreateAuthorToken: %v", err)
	}

	newRouter := func(s store.Store) chi.Router {
		h := NewHandler(s, nil, nil, nil)
		r := chi.NewRouter()
		h.Mount(r)
		return r
	}
	okRouter := newRouter(st)
	inactiveRouter := newRouter(authorAuthStore{Store: st, acc: &store.AccountRecord{ID: "disabled-1", Name: "Disabled", Kind: "human", Roles: []string{rbac.RoleAuthor}, Status: "disabled"}})
	failRouter := newRouter(authorAuthStore{Store: st, err: errors.New("sql: database is locked: driver secret detail")})

	cases := []struct {
		name       string
		router     chi.Router
		method     string
		bearer     string
		wantStatus int
		wantCode   int
		wantData   string
	}{
		{"missing token is 401", okRouter, http.MethodPost, "", http.StatusUnauthorized, -32001, berr.CodeUnauthenticated},
		{"malformed token is 401", okRouter, http.MethodPost, "not-an-author-token", http.StatusUnauthorized, -32001, berr.CodeUnauthenticated},
		{"unknown author token is 401", okRouter, http.MethodPost, "bsql_a_unknown_token", http.StatusUnauthorized, -32001, berr.CodeUnauthenticated},
		{"consumer token is 403", okRouter, http.MethodPost, "bsql_c_not_author", http.StatusForbidden, -32001, berr.CodeForbidden},
		{"inactive account is 403", inactiveRouter, http.MethodPost, tok, http.StatusForbidden, -32001, berr.CodeForbidden},
		{"store failure is 500", failRouter, http.MethodPost, tok, http.StatusInternalServerError, -32603, berr.CodeExecutionFailed},
		{"GET missing token is 401", okRouter, http.MethodGet, "", http.StatusUnauthorized, -32001, berr.CodeUnauthenticated},
		{"GET consumer token is 403", okRouter, http.MethodGet, "bsql_c_not_author", http.StatusForbidden, -32001, berr.CodeForbidden},
		{"GET inactive account is 403", inactiveRouter, http.MethodGet, tok, http.StatusForbidden, -32001, berr.CodeForbidden},
		{"GET store failure is 500", failRouter, http.MethodGet, tok, http.StatusInternalServerError, -32603, berr.CodeExecutionFailed},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var body io.Reader
			if tc.method == http.MethodPost {
				raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"})
				body = bytes.NewReader(raw)
			}
			req := httptest.NewRequest(tc.method, "/mcp-author", body)
			if tc.bearer != "" {
				req.Header.Set("Authorization", "Bearer "+tc.bearer)
			}
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			tc.router.ServeHTTP(rec, req)

			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d: %s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			errCode, dataCode, traceID := decodeRPCError(t, rec.Body.Bytes())
			if errCode != tc.wantCode || dataCode != tc.wantData {
				t.Fatalf("JSON-RPC code/data.code = %d/%q, want %d/%q", errCode, dataCode, tc.wantCode, tc.wantData)
			}
			if traceID == "" || rec.Header().Get("X-Bastion-Trace-Id") == "" {
				t.Fatalf("expected a trace ID in header and body: %s", rec.Body.String())
			}
			if tc.wantStatus == http.StatusInternalServerError && (strings.Contains(rec.Body.String(), "driver secret detail") || strings.Contains(rec.Body.String(), "database is locked")) {
				t.Fatalf("500 response leaked the store error: %s", rec.Body.String())
			}
		})
	}
}
