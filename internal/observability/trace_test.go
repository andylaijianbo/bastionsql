package observability

import (
	"bytes"
	"encoding/json"
	"io"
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
	exp.emitBatchContext(t.Context(), []SpanEvent{{TraceID: "t", SpanID: "s", Name: "GET /x", StartTime: time.Now()}})

	if calls.Load() != 1 {
		t.Fatalf("export calls = %d, want 1", calls.Load())
	}
	if !strings.Contains(logs.String(), "otlp span export rejected") {
		t.Fatalf("missing rejection log: %q", logs.String())
	}
	if exp.FailedExports() != 1 {
		t.Fatalf("FailedExports = %d, want 1", exp.FailedExports())
	}
}

func TestExporterPayloadResourceHeadersAndPrecision(t *testing.T) {
	var body []byte
	var auth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth = r.Header.Get("Authorization")
		body, _ = io.ReadAll(r.Body)
	}))
	defer srv.Close()

	exp := NewExporter(srv.URL, ExporterOptions{ServiceVersion: "1.2.3", Role: "data", Headers: ParseHeaders("Authorization=Bearer%20abc, x-tenant = t1")})
	defer func() { _ = exp.Close() }()
	start := time.Unix(1700000000, 0)
	exp.emitBatchContext(t.Context(), []SpanEvent{{TraceID: "t", SpanID: "s", Name: "GET /svc/x", StartTime: start, Duration: 250 * time.Microsecond, StatusCode: 503}})

	if auth != "Bearer abc" {
		t.Fatalf("Authorization header = %q, want URL-decoded value", auth)
	}
	var doc struct {
		ResourceSpans []struct {
			Resource struct {
				Attributes []struct {
					Key   string
					Value map[string]any
				}
			}
			ScopeSpans []struct {
				Spans []map[string]any
			}
		}
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		t.Fatalf("decode %s: %v", body, err)
	}
	attrs := map[string]any{}
	for _, a := range doc.ResourceSpans[0].Resource.Attributes {
		attrs[a.Key] = a.Value["stringValue"]
	}
	if attrs["service.name"] != "bastionsql" || attrs["service.version"] != "1.2.3" || attrs["bastion.role"] != "data" {
		t.Fatalf("resource attributes = %v", attrs)
	}
	span := doc.ResourceSpans[0].ScopeSpans[0].Spans[0]
	if span["startTimeUnixNano"] != "1700000000000000000" || span["endTimeUnixNano"] != "1700000000000250000" {
		t.Fatalf("timestamps must be decimal strings with sub-millisecond precision: %v / %v", span["startTimeUnixNano"], span["endTimeUnixNano"])
	}
	if exp.FailedExports() != 0 {
		t.Fatalf("FailedExports = %d after a successful export", exp.FailedExports())
	}
}

func TestExporterSpanKind(t *testing.T) {
	var body []byte
	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { body, _ = io.ReadAll(r.Body) }))
	defer srv.Close()
	exp := &Exporter{endpoint: srv.URL, client: srv.Client()}
	exp.emitBatchContext(t.Context(), []SpanEvent{{TraceID: "t", SpanID: "a", Name: "GET /x", StartTime: time.Now(), StatusCode: 200}, {TraceID: "t", SpanID: "b", Name: "op", StartTime: time.Now(), StatusCode: 200, Kind: SpanKindInternal}})
	var doc struct {
		ResourceSpans []struct {
			ScopeSpans []struct{ Spans []map[string]any }
		}
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		t.Fatal(err)
	}
	spans := doc.ResourceSpans[0].ScopeSpans[0].Spans
	if spans[0]["kind"] != float64(SpanKindServer) || spans[1]["kind"] != float64(SpanKindInternal) {
		t.Fatalf("kinds = %v / %v, want 2 (zero default) and 1", spans[0]["kind"], spans[1]["kind"])
	}
}
