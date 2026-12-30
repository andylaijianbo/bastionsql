package observability

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/go-chi/chi/v5"
)

type sinkSpan struct {
	TraceID, SpanID, ParentSpanID, Name string
	Kind                                int
	Status                              struct{ Code int }
	Attributes                          []struct {
		Key   string
		Value map[string]any
	}
}

func (s sinkSpan) attr(k string) (any, bool) {
	for _, a := range s.Attributes {
		if a.Key == k {
			for _, v := range a.Value {
				return v, true
			}
		}
	}
	return nil, false
}

func collect(t *testing.T) (*Exporter, func() map[string]sinkSpan) {
	t.Helper()
	var mu sync.Mutex
	var spans []sinkSpan
	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var doc struct {
			ResourceSpans []struct{ ScopeSpans []struct{ Spans []sinkSpan } }
		}
		if err := json.Unmarshal(body, &doc); err != nil {
			t.Errorf("decode OTLP payload: %v", err)
		}
		mu.Lock()
		defer mu.Unlock()
		for _, rs := range doc.ResourceSpans {
			for _, ss := range rs.ScopeSpans {
				spans = append(spans, ss.Spans...)
			}
		}
	}))
	t.Cleanup(srv.Close)
	exp := NewExporter(srv.URL)
	return exp, func() map[string]sinkSpan {
		_ = exp.Close()
		mu.Lock()
		defer mu.Unlock()
		out := map[string]sinkSpan{}
		for _, s := range spans {
			if _, dup := out[s.Name]; dup {
				t.Fatalf("span %q exported twice", s.Name)
			}
			out[s.Name] = s
		}
		return out
	}
}

func TestStartSpanWithoutExporterIsNoop(t *testing.T) {
	for _, ctx := range []context.Context{context.Background(), withExporter(context.Background(), NewExporter(""))} {
		got, end := StartSpan(ctx, "x", map[string]any{"a": 1})
		if got != ctx {
			t.Fatal("StartSpan without an enabled exporter must return ctx unchanged")
		}
		end(500, nil)
		end.Finish(berr.New(berr.CodeTimeout, "t"), nil)
	}
}

func TestStartSpanNestsUnderMiddlewareSpan(t *testing.T) {
	exp, flush := collect(t)
	attrs := map[string]any{"bastion.datasource.id": "ds-1"}
	r := chi.NewRouter()
	r.Use(Middleware(exp))
	r.Get("/svc/{id}", func(w http.ResponseWriter, req *http.Request) {
		ctx, endChild := StartSpan(req.Context(), "child", attrs)
		_, endGrand := StartSpan(ctx, "grandchild", attrs)
		endGrand.Finish(berr.New(berr.CodeTimeout, "query timed out after SELECT secret"), map[string]any{"db.row_count": 0})
		endGrand(200, nil) // second end must not emit again
		endChild(200, map[string]any{"db.row_count": 3})
		w.WriteHeader(http.StatusNoContent)
	})
	req := httptest.NewRequest(http.MethodGet, "/svc/a", nil)
	req.Header.Set("traceparent", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
	r.ServeHTTP(httptest.NewRecorder(), req)

	spans := flush()
	server, child, grand := spans["GET /svc/{id}"], spans["child"], spans["grandchild"]
	if len(spans) != 3 {
		t.Fatalf("spans = %+v, want 3", spans)
	}
	if server.Kind != SpanKindServer || child.Kind != SpanKindInternal || grand.Kind != SpanKindInternal {
		t.Fatalf("kinds = %d/%d/%d", server.Kind, child.Kind, grand.Kind)
	}
	for _, s := range []sinkSpan{server, child, grand} {
		if s.TraceID != "4bf92f3577b34da6a3ce929d0e0e4736" {
			t.Fatalf("span %q traceId = %q", s.Name, s.TraceID)
		}
	}
	if server.ParentSpanID != "00f067aa0ba902b7" || child.ParentSpanID != server.SpanID || grand.ParentSpanID != child.SpanID {
		t.Fatalf("parent chain broken: server=%+v child=%+v grand=%+v", server, child, grand)
	}
	if server.SpanID == child.SpanID || child.SpanID == grand.SpanID {
		t.Fatal("span IDs must be distinct")
	}
	if v, _ := child.attr("db.row_count"); v != float64(3) || child.Status.Code != 1 {
		t.Fatalf("child = %+v", child)
	}
	if _, ok := child.attr("http.response.status_code"); ok {
		t.Fatal("internal spans must not carry http.response.status_code")
	}
	if v, _ := grand.attr(AttrErrorCode); v != berr.CodeTimeout || grand.Status.Code != 2 {
		t.Fatalf("grandchild error span = %+v", grand)
	}
	for _, a := range grand.Attributes {
		if s, _ := a.Value["stringValue"].(string); s != "" && s != berr.CodeTimeout && s != "ds-1" {
			t.Fatalf("unexpected string attribute %s=%q; error text must not be exported", a.Key, s)
		}
	}
	if len(attrs) != 1 {
		t.Fatalf("caller attrs mutated: %v", attrs)
	}
}

func TestFinishUnclassifiedError(t *testing.T) {
	exp, flush := collect(t)
	ctx := withExporter(context.WithValue(context.Background(), traceContextKey, TraceContext{TraceID: "4bf92f3577b34da6a3ce929d0e0e4736", SpanID: "00f067aa0ba902b7"}), exp)
	_, end := StartSpan(ctx, "op", nil)
	end.Finish(io.ErrUnexpectedEOF, nil)
	op := flush()["op"]
	if v, _ := op.attr(AttrErrorCode); v != "ERROR" || op.Status.Code != 2 {
		t.Fatalf("op = %+v", op)
	}
}
