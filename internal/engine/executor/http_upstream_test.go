package executor_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	"github.com/bastionsql/bastionsql/internal/engine/executor"
)

func TestHTTPUpstreamWritePreview(t *testing.T) {
	var calls atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			t.Errorf("unexpected method %s", r.Method)
		}
		calls.Add(1)
		_, _ = w.Write([]byte("[]"))
	}))
	defer target.Close()

	upstream := executor.NewHTTPUpstreamExecutor(datasource.NewNetGuard([]string{"127.0.0.1"}, false))
	input := executor.ExecutionContext{
		Mode: "dry-run",
		Definition: &contract.APIDefinition{API: contract.APIMeta{
			Method: http.MethodPost, Upstream: &contract.UpstreamConfig{URL: target.URL},
		}},
	}
	preview, err := upstream.Execute(context.Background(), input)
	if err != nil || preview.Metadata["dispatched"] != false || preview.RowCount != 0 || calls.Load() != 0 {
		t.Fatalf("dry run: result=%v calls=%d err=%v", preview, calls.Load(), err)
	}
	input.Mode = "debug"
	if _, err := upstream.Execute(context.Background(), input); err == nil || calls.Load() != 0 {
		t.Fatalf("debug: calls=%d err=%v", calls.Load(), err)
	}
	input.Mode = "consume"
	if _, err := upstream.Execute(context.Background(), input); err != nil || calls.Load() != 1 {
		t.Fatalf("consume: calls=%d err=%v", calls.Load(), err)
	}
}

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
