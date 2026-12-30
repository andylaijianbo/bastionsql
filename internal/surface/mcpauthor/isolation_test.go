package mcpauthor

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/go-chi/chi/v5"
)

// TestMCPAuthorConcurrentActorsStayIsolated sends concurrent /mcp-author
// calls from an author allowed to list datasources and one who is not,
// through the single shared server, and checks that every result matches
// its own caller's identity and trace ID.
func TestMCPAuthorConcurrentActorsStayIsolated(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:mcpauthor_isolation_test?mode=memory&cache=shared", migrations.FS, kr, []byte("mcpa-hmac-test-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	tokens := map[string]string{"author-ok": "bsql_a_isolation_ok_0001", "author-none": "bsql_a_isolation_none_01"}
	roles := map[string][]string{"author-ok": {rbac.RoleAuthor}, "author-none": nil}
	for id, tok := range tokens {
		if err := st.UpsertAccount(ctx, store.AccountRecord{ID: id, Name: id, Kind: "human", Roles: roles[id], Status: "active"}); err != nil {
			t.Fatalf("UpsertAccount: %v", err)
		}
		if err := st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_" + id, AccountID: id, Name: "cli", Prefix: tok[:12], TokenHash: hash.SHA256Hex([]byte(tok))}); err != nil {
			t.Fatalf("CreateAuthorToken: %v", err)
		}
	}
	_ = st.UpsertDatasource(ctx, store.DatasourceRecord{ID: "ds-iso", Name: "Iso", Dialect: "sqlite", Environment: "dev", Status: "connected"}, store.DatasourceConnection{RawPath: ":memory:"})

	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	h := NewHandler(st, gov, nil, nil)
	r := chi.NewRouter()
	r.Use(observability.Middleware(nil))
	h.Mount(r)

	var wg sync.WaitGroup
	for w := 0; w < 8; w++ {
		for id, tok := range tokens {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := 0; i < 10; i++ {
					traceID := fmt.Sprintf("%016x%016x", w+1, len(id)*100+i+1)
					raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": "bastion_author_list_datasources", "arguments": map[string]any{}}})
					req := httptest.NewRequest(http.MethodPost, "/mcp-author", bytes.NewReader(raw))
					req.Header.Set("Authorization", "Bearer "+tok)
					req.Header.Set("Content-Type", "application/json")
					req.Header.Set("Accept", "application/json, text/event-stream")
					req.Header.Set("traceparent", "00-"+traceID+"-00f067aa0ba902b7-01")
					rec := httptest.NewRecorder()
					r.ServeHTTP(rec, req)
					body := rec.Body.String()
					switch id {
					case "author-ok":
						if !strings.Contains(body, "ds-iso") || strings.Contains(body, `"isError":true`) {
							t.Errorf("%s: %s", id, body)
						}
					default:
						if !strings.Contains(body, `"isError":true`) || !strings.Contains(body, "api:read") || !strings.Contains(body, traceID) {
							t.Errorf("%s (trace %s): %s", id, traceID, body)
						}
					}
				}
			}()
		}
	}
	wg.Wait()
}
