package pythonsandbox

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

func TestSidecarRunnerSuccessAndAuthHeader(t *testing.T) {
	var gotAuth string
	var gotReq sidecarRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/transform" || r.Method != http.MethodPost {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
			return
		}
		gotAuth = r.Header.Get("Authorization")
		if err := json.NewDecoder(r.Body).Decode(&gotReq); err != nil {
			t.Errorf("decode body: %v", err)
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"rows":[{"id":"a","double":4}],"truncated":true}`))
	}))
	defer srv.Close()

	runner, err := NewSidecarRunner(srv.URL+"/", "secret-token", srv.Client())
	if err != nil {
		t.Fatalf("NewSidecarRunner: %v", err)
	}
	res, err := runner.Transform(context.Background(), "def transform(p): return p['rows']", map[string]any{"rows": []any{}}, 2*time.Second, 256)
	if err != nil {
		t.Fatalf("Transform: %v", err)
	}
	if gotAuth != "Bearer secret-token" {
		t.Fatalf("expected bearer header, got %q", gotAuth)
	}
	if gotReq.TimeoutMs != 2000 || gotReq.MemoryMB != 256 || gotReq.Script == "" {
		t.Fatalf("unexpected sidecar request payload: %+v", gotReq)
	}
	if len(res.Rows) != 1 || !res.Truncated || res.Rows[0]["double"] != float64(4) {
		t.Fatalf("unexpected result: %+v", res)
	}
}

func TestSidecarRunnerErrorMapping(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		code   string
	}{
		{"validation", http.StatusBadRequest, `{"error":"script too large"}`, berr.CodeValidationFailed},
		{"timeout", http.StatusGatewayTimeout, `{"error":"timeout"}`, berr.CodeTimeout},
		{"exec_error", http.StatusInternalServerError, `{"error":"boom"}`, berr.CodeExecutionFailed},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			runner, err := NewSidecarRunner(srv.URL, "", srv.Client())
			if err != nil {
				t.Fatalf("NewSidecarRunner: %v", err)
			}
			_, err = runner.Transform(context.Background(), "def transform(p): return []", map[string]any{}, time.Second, 128)
			be, ok := berr.AsBastionError(err)
			if !ok || be.Code != tc.code {
				t.Fatalf("want code %s, got %v", tc.code, err)
			}
		})
	}
}

func TestSidecarRunnerResponseCap(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`[` + strings.Repeat(`{"a":1},`, (maxOutputBytes/7)+16) + `{"a":1}]`))
	}))
	defer srv.Close()
	runner, err := NewSidecarRunner(srv.URL, "", srv.Client())
	if err != nil {
		t.Fatalf("NewSidecarRunner: %v", err)
	}
	_, err = runner.Transform(context.Background(), "def transform(p): return []", map[string]any{}, 2*time.Second, 128)
	if err == nil || !strings.Contains(err.Error(), "exceeds") {
		t.Fatalf("expected response size cap error, got %v", err)
	}
}

func TestSidecarRunnerTimeout(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(5 * time.Second):
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	runner, err := NewSidecarRunner(srv.URL, "", srv.Client())
	if err != nil {
		t.Fatalf("NewSidecarRunner: %v", err)
	}
	// Note: SidecarRunner adds timeoutGrace (2s); use a parent context deadline so the test runs fast.
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	_, err = runner.Transform(ctx, "def transform(p): return []", map[string]any{}, time.Second, 128)
	be, ok := berr.AsBastionError(err)
	if !ok || be.Code != berr.CodeTimeout {
		t.Fatalf("expected CodeTimeout, got %v", err)
	}
}

func TestNewSidecarRunnerRejectsBadURL(t *testing.T) {
	for _, raw := range []string{"", "ftp://example.com", "not-a-url"} {
		if _, err := NewSidecarRunner(raw, "", nil); err == nil {
			t.Fatalf("expected error for URL %q", raw)
		}
	}
}
