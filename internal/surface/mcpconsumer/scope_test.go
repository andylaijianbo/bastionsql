package mcpconsumer_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcpconsumer"
	"github.com/go-chi/chi/v5"
)

// TestConsumerMCPDescribeAPIHonorsOAuthScopes checks that bastion_describe_api
// applies the token's OAuth scopes like discover and invoke do: an API the
// consumer is bound to but the token is not scoped for reads as unauthorized.
func TestConsumerMCPDescribeAPIHonorsOAuthScopes(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("mcp-consumer-secret-32-bytes!!!!"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("mcp-consumer-hmac-32-bytes-len!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	const consumerID, staticSecret = "consumer-scoped", "bsql_c_scope_static_secret"
	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: consumerID, Name: consumerID, Kind: "agent", Status: store.StatusActive})
	_ = st.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{ID: "cc-scope", ConsumerID: consumerID, Name: "k", Prefix: "bsql_c_scope", SecretHash: hash.SHA256Hex([]byte(staticSecret))})
	for _, apiID := range []string{"api-allowed", "api-secret"} {
		def := contract.APIDefinition{
			API:    contract.APIMeta{ID: apiID, Name: apiID, Description: apiID + "-description", Kind: contract.KindSQLRead, Method: "GET", Path: "/v1/" + apiID, DataSource: "demo-db"},
			SQL:    "SELECT 1 AS " + strings.ReplaceAll(apiID, "-", "_") + "_col",
			Fields: []contract.FieldDef{{Name: strings.ReplaceAll(apiID, "-", "_") + "_col", Type: "INTEGER", Permission: contract.FieldAllowed}},
		}
		defBytes, _ := json.Marshal(def)
		if err := st.CreateRelease(ctx, store.ReleaseRecord{APIID: apiID, ReleaseNo: 1, Environment: "prod", DefinitionJSON: defBytes, DefinitionHash: apiID, CreatedBy: "admin"}); err != nil {
			t.Fatalf("CreateRelease: %v", err)
		}
		_ = st.UpsertBinding(ctx, store.AccessBindingRecord{ID: "b-" + apiID, ConsumerID: consumerID, APIID: apiID, Environment: "prod", RateLimitPerMin: 1000, ApprovedBy: "admin"})
	}

	svc := engine.NewExecutionService(st, nil, nil, nil, []byte("mcp-scope-test-signing-key-0123456"))
	t.Cleanup(func() { _ = svc.Close() })
	const publicURL = "https://bastion.example.com"
	scopedToken, _, err := svc.IssueOAuthTokenWithAudience(consumerID, "client-scope", []string{"api:api-allowed:prod"}, time.Hour, publicURL+"/mcp")
	if err != nil {
		t.Fatalf("IssueOAuthToken: %v", err)
	}
	h := mcpconsumer.NewHandler(svc)
	h.SetPublicURL(publicURL)
	r := chi.NewRouter()
	h.Mount(r)

	describe := func(bearer, apiID string) (bool, string) {
		t.Helper()
		params := map[string]any{"name": "bastion_describe_api", "arguments": map[string]any{"apiId": apiID}}
		raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params})
		req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+bearer)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		var out struct {
			Result struct {
				IsError bool `json:"isError"`
			} `json:"result"`
			Error any `json:"error"`
		}
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &out) != nil || out.Error != nil {
			t.Fatalf("describe %s: status %d body %s", apiID, rec.Code, rec.Body.String())
		}
		return out.Result.IsError, rec.Body.String()
	}

	if isErr, body := describe(scopedToken, "api-allowed"); isErr || !strings.Contains(body, "api_allowed_col") {
		t.Fatalf("scoped token must describe the in-scope API: %s", body)
	}
	isErr, body := describe(scopedToken, "api-secret")
	if !isErr || !strings.Contains(body, "not authorized or does not exist") {
		t.Fatalf("scoped token must not describe the out-of-scope API: %s", body)
	}
	for _, leak := range []string{"api_secret_col", "api-secret-description", "/v1/api-secret"} {
		if strings.Contains(body, leak) {
			t.Fatalf("out-of-scope describe leaked %q: %s", leak, body)
		}
	}
	// A static consumer credential carries no scopes and sees every binding.
	if isErr, body := describe(staticSecret, "api-secret"); isErr || !strings.Contains(body, "api_secret_col") {
		t.Fatalf("static credential must describe every bound API: %s", body)
	}
}
