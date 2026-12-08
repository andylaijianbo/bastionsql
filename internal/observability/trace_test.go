package observability

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestTraceparentAndMiddleware(t *testing.T) {
	valid := "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
	tc, ok := ParseTraceparent(valid)
	if !ok || tc.TraceID != "4bf92f3577b34da6a3ce929d0e0e4736" || tc.Flags != "01" || len(tc.SpanID) != 16 {
		t.Fatalf("ParseTraceparent(valid) = (%+v, %v)", tc, ok)
	}

	for _, bad := range []string{
		"",
		"01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
		"00-00000000000000000000000000000000-00f067aa0ba902b7-01",
		"00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
		"00-zzzz2f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
	} {
		if _, ok := ParseTraceparent(bad); ok {
			t.Fatalf("expected invalid traceparent %q to fail", bad)
		}
	}

	var gotTraceID string
	h := Middleware(nil)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotTraceID = FromContext(r.Context()).TraceID
		w.WriteHeader(http.StatusNoContent)
	}))

	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	req.Header.Set("traceparent", valid)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusNoContent || gotTraceID != "4bf92f3577b34da6a3ce929d0e0e4736" {
		t.Fatalf("propagated traceID = %q (status %d)", gotTraceID, rec.Code)
	}
	if _, ok := ParseTraceparent(rec.Header().Get("traceparent")); !ok {
		t.Fatalf("response traceparent invalid: %q", rec.Header().Get("traceparent"))
	}
}

func TestExporterLogsRejectedBatch(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path == "/fail" {
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	defer srv.Close()

	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	defer slog.SetDefault(previous)

	exp := &Exporter{endpoint: srv.URL + "/fail", client: srv.Client()}
	exp.emitBatch([]SpanEvent{{TraceID: "t", SpanID: "s", Name: "GET /x", StartTime: time.Now()}})

	if calls.Load() != 1 {
		t.Fatalf("export calls = %d, want 1", calls.Load())
	}
	if !strings.Contains(logs.String(), "otlp span export rejected") {
		t.Fatalf("missing rejection log: %q", logs.String())
	}
}
