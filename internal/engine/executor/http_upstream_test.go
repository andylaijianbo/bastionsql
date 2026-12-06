package executor_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	"github.com/bastionsql/bastionsql/internal/engine/executor"
)

func TestHTTPUpstreamPlaceholderSliceAndSSRFGuard(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("status") != "paid" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode([]map[string]any{
			{"id": "1"},
			{"id": "2"},
			{"id": "3"},
		})
	}))
	defer ts.Close()

	guard := datasource.NewNetGuard([]string{"127.0.0.1", "localhost"}, false)
	upExec := executor.NewHTTPUpstreamExecutor(guard)

	out, err := upExec.Execute(context.Background(), executor.ExecutionContext{
		APIID:   "ext-orders",
		Kind:    contract.KindHTTPUpstream,
		Params:  map[string]any{"status": "paid"},
		MaxRows: 2,
		Definition: &contract.APIDefinition{
			API: contract.APIMeta{
				ID:     "ext-orders",
				Kind:   contract.KindHTTPUpstream,
				Method: "GET",
				Path:   "/v1/ext",
				Upstream: &contract.UpstreamConfig{
					URL: ts.URL + "/items?status=:status",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("http-upstream Execute failed: %v", err)
	}
	if out.RowCount != 2 || !out.Truncated || out.Rows[0]["id"] != "1" {
		t.Fatalf("unexpected upstream outcome: %#v", out)
	}

	// SSRF metadata IP blocked
	if _, err := upExec.Execute(context.Background(), executor.ExecutionContext{
		Kind: contract.KindHTTPUpstream,
		Definition: &contract.APIDefinition{
			API: contract.APIMeta{
				Kind: contract.KindHTTPUpstream,
				Upstream: &contract.UpstreamConfig{
					URL: "http://169.254.169.254/latest/meta-data/",
				},
			},
		},
	}); err == nil {
		t.Fatal("expected IMDS SSRF target to be blocked")
	}
}
