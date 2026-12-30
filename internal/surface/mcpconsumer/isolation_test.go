package mcpconsumer_test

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

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcpconsumer"
	"github.com/go-chi/chi/v5"
)

// TestConsumerMCPConcurrentCallersStayIsolated runs many concurrent /mcp
// requests from two consumers through the shared servers and checks that
// each response carries only its own caller's grants and trace ID.
func TestConsumerMCPConcurrentCallersStayIsolated(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("mcp-consumer-secret-32-bytes!!!!"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("mcp-consumer-hmac-32-bytes-len!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	secrets := map[string]string{"api-alpha": "bsql_c_iso_alpha_secret", "api-beta": "bsql_c_iso_beta_secret"}
	for i, apiID := range []string{"api-alpha", "api-beta"} {
		def := contract.APIDefinition{
			API:    contract.APIMeta{ID: apiID, Name: apiID, Kind: contract.KindSQLRead, Method: "GET", Path: "/v1/" + apiID, DataSource: "demo-db"},
			SQL:    "SELECT 1 AS one",
			Fields: []contract.FieldDef{{Name: "one", Type: "INTEGER", Permission: contract.FieldAllowed}},
		}
		defBytes, _ := json.Marshal(def)
		if err := st.CreateRelease(ctx, store.ReleaseRecord{APIID: apiID, ReleaseNo: 1, Environment: "prod", DefinitionJSON: defBytes, DefinitionHash: apiID, CreatedBy: "admin"}); err != nil {
			t.Fatalf("CreateRelease: %v", err)
		}
		consumerID := "consumer-" + apiID
		_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: consumerID, Name: consumerID, Kind: "agent", Status: store.StatusActive})
		_ = st.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{ID: fmt.Sprintf("cc-%d", i), ConsumerID: consumerID, Name: "k", Prefix: "bsql_c_iso", SecretHash: hash.SHA256Hex([]byte(secrets[apiID]))})
		_ = st.UpsertBinding(ctx, store.AccessBindingRecord{ID: fmt.Sprintf("b-%d", i), ConsumerID: consumerID, APIID: apiID, Environment: "prod", RateLimitPerMin: 1_000_000, ApprovedBy: "admin"})
	}

	svc := engine.NewExecutionService(st, nil, nil, nil, nil)
	t.Cleanup(func() { _ = svc.Close() })
	h := mcpconsumer.NewHandler(svc)
	r := chi.NewRouter()
	r.Use(observability.Middleware(nil))
	h.Mount(r)

	call := func(secret, query, traceID, method string, params any) map[string]any {
		raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
		req := httptest.NewRequest(http.MethodPost, "/mcp"+query, bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+secret)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set("traceparent", "00-"+traceID+"-00f067aa0ba902b7-01")
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		var out struct {
			Result map[string]any `json:"result"`
			Error  any            `json:"error"`
		}
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &out) != nil || out.Error != nil {
			t.Errorf("%s %s: status %d body %s", method, query, rec.Code, rec.Body.String())
			return nil
		}
		return out.Result
	}

	const workers, rounds = 8, 10
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		for own, secret := range secrets {
			other := "api-beta"
			if own == "api-beta" {
				other = "api-alpha"
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := 0; i < rounds; i++ {
					traceID := fmt.Sprintf("%016x%016x", w+1, len(own)*1000+i+1)
					checkOwn := func(what string, v any) {
						b, _ := json.Marshal(v)
						if s := string(b); !strings.Contains(s, own) || strings.Contains(s, other) {
							t.Errorf("%s for %s: %s", what, own, s)
						}
					}
					if res := call(secret, "", traceID, "tools/call", map[string]any{"name": "bastion_discover_apis", "arguments": map[string]any{}}); res != nil {
						checkOwn("discover", res["structuredContent"])
					}
					if res := call(secret, "", traceID, "resources/list", map[string]any{}); res != nil {
						checkOwn("resources/list", res["resources"])
					}
					if res := call(secret, "?mode=direct", traceID, "tools/list", map[string]any{}); res != nil {
						checkOwn("direct tools/list", res["tools"])
					}
					// The other consumer's direct tool is not callable.
					raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": strings.ReplaceAll(other, "-", "_"), "arguments": map[string]any{}}})
					req := httptest.NewRequest(http.MethodPost, "/mcp?mode=direct", bytes.NewReader(raw))
					req.Header.Set("Authorization", "Bearer "+secret)
					req.Header.Set("Content-Type", "application/json")
					req.Header.Set("Accept", "application/json, text/event-stream")
					rec := httptest.NewRecorder()
					r.ServeHTTP(rec, req)
					if !strings.Contains(rec.Body.String(), `"code":-32602`) || !strings.Contains(rec.Body.String(), "unknown tool") {
						t.Errorf("calling %s's tool as %s: %s", other, own, rec.Body.String())
					}
					// An in-band tool error carries this request's trace ID.
					if res := call(secret, "", traceID, "tools/call", map[string]any{"name": "bastion_describe_api", "arguments": map[string]any{"apiId": other}}); res != nil {
						b, _ := json.Marshal(res)
						if !strings.Contains(string(b), "(Trace: "+traceID+")") {
							t.Errorf("describe error for %s lacks trace %s: %s", own, traceID, b)
						}
					}
				}
			}()
		}
	}
	wg.Wait()
}
