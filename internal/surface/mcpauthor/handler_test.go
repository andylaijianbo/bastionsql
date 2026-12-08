package mcpauthor

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bastionsql/bastionsql/internal/governance"
	"github.com/bastionsql/bastionsql/internal/governance/policy"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	"github.com/bastionsql/bastionsql/internal/store/migrations"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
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

	// Consumer token must be rejected
	if rec := callRPC("bsql_c_not_author", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}); rec.Code != http.StatusForbidden {
		t.Fatalf("consumer token status = %d, want 403", rec.Code)
	}

	// tools/list returns exactly the 6 safe authoring tools
	rec := callRPC(tok, map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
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
