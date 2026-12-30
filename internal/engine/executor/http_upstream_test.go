package executor_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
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

func TestHTTPUpstreamInvalidRequestHintsWithoutRawError(t *testing.T) {
	upExec := executor.NewHTTPUpstreamExecutor(datasource.NewNetGuard([]string{"127.0.0.1"}, false))
	_, err := upExec.Execute(context.Background(), executor.ExecutionContext{
		Mode: "consume",
		Definition: &contract.APIDefinition{API: contract.APIMeta{
			ID: "bad-method", Kind: contract.KindHTTPUpstream, Method: "POST INVALID",
			Upstream: &contract.UpstreamConfig{URL: "http://127.0.0.1:1/items"},
		}},
	})
	if err == nil {
		t.Fatal("expected an invalid HTTP method to fail request construction")
	}
	be, ok := berr.AsBastionError(err)
	if !ok {
		t.Fatalf("expected a BastionError, got %T: %v", err, err)
	}
	if be.Code != berr.CodeValidationFailed || be.HTTPStatus != 400 {
		t.Fatalf("code/status = %s/%d, want %s/400", be.Code, be.HTTPStatus, berr.CodeValidationFailed)
	}
	for _, leaked := range []string{"net/http", "invalid method", "POST INVALID"} {
		if strings.Contains(be.Message, leaked) {
			t.Fatalf("message leaked %q from the raw request error: %q", leaked, be.Message)
		}
	}
	for _, hint := range []string{"HTTP method", "GET, POST, PUT, PATCH", "http:// or https://"} {
		if !strings.Contains(be.Message, hint) {
			t.Fatalf("message %q is missing the expected-format hint %q", be.Message, hint)
		}
	}
	if be.Cause == nil {
		t.Fatal("expected the net/http error to stay attached as cause for the server log")
	}
}
