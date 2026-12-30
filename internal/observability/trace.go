package observability

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/go-chi/chi/v5"
)

type ctxKey string

const traceContextKey ctxKey = "bastion_trace"

type TraceContext struct{ TraceID, SpanID, ParentSpanID, Flags string }

type SpanEvent struct {
	TraceID      string        `json:"traceId"`
	SpanID       string        `json:"spanId"`
	ParentSpanID string        `json:"parentSpanId,omitempty"`
	Name         string        `json:"name"`
	StartTime    time.Time     `json:"startTime"`
	Duration     time.Duration `json:"duration"`
	StatusCode   int           `json:"statusCode"`
	// Kind is the OTLP span kind; 0 means SpanKindServer.
	Kind       int            `json:"kind,omitempty"`
	Attributes map[string]any `json:"attributes,omitempty"`
}

// ExporterOptions configures the OTLP/HTTP JSON span exporter.
type ExporterOptions struct {
	// ServiceVersion and Role are reported as the service.version and
	// bastion.role resource attributes; service.name is always "bastionsql".
	ServiceVersion, Role string
	// Headers are sent with every export request, typically an
	// Authorization header for a hosted collector. Parse them with
	// ParseHeaders from BASTION_OTLP_HEADERS / OTEL_EXPORTER_OTLP_HEADERS.
	Headers map[string]string
}

type Exporter struct {
	endpoint string
	client   *http.Client
	headers  map[string]string
	resource []map[string]any
	ch       chan SpanEvent
	dropped  atomic.Uint64
	failed   atomic.Uint64
	stopCh   chan struct{}
	closed   atomic.Bool
	stopOnce sync.Once
	wg       sync.WaitGroup
}

func (e *Exporter) DroppedSpans() uint64 {
	if e == nil {
		return 0
	}
	return e.dropped.Load()
}

// FailedExports counts export requests that failed to send or were rejected
// by the collector. Each failed request loses one batch of spans.
func (e *Exporter) FailedExports() uint64 {
	if e == nil {
		return 0
	}
	return e.failed.Load()
}

// ParseHeaders parses the OTEL_EXPORTER_OTLP_HEADERS format: comma-separated
// key=value pairs whose values may be URL-encoded.
func ParseHeaders(raw string) map[string]string {
	out := map[string]string{}
	for _, pair := range text.SplitCSV(raw) {
		k, v, ok := strings.Cut(pair, "=")
		if !ok || strings.TrimSpace(k) == "" {
			continue
		}
		if dec, err := url.QueryUnescape(strings.TrimSpace(v)); err == nil {
			v = dec
		}
		out[strings.TrimSpace(k)] = v
	}
	return out
}

// resourceAttributes is the OTLP resource of every exported span.
func resourceAttributes(o ExporterOptions) []map[string]any {
	attr := func(k, v string) map[string]any {
		return map[string]any{"key": k, "value": map[string]any{"stringValue": v}}
	}
	out := []map[string]any{attr("service.name", "bastionsql")}
	if o.ServiceVersion != "" {
		out = append(out, attr("service.version", o.ServiceVersion))
	}
	if o.Role != "" {
		out = append(out, attr("bastion.role", o.Role))
	}
	return out
}

func NewExporter(endpoint string, opts ...ExporterOptions) *Exporter {
	var o ExporterOptions
	if len(opts) > 0 {
		o = opts[0]
	}
	e := &Exporter{endpoint: strings.TrimSpace(endpoint), client: &http.Client{Timeout: 2 * time.Second}, headers: o.Headers, resource: resourceAttributes(o), ch: make(chan SpanEvent, 256), stopCh: make(chan struct{})}
	if e.endpoint != "" {
		e.wg.Add(1)
		go e.loop()
	}
	return e
}

func (e *Exporter) Emit(span SpanEvent) {
	if e != nil && e.endpoint != "" && !e.closed.Load() {
		select {
		case e.ch <- span:
		default:
			e.dropped.Add(1)
		}
	}
}
func (e *Exporter) Close() error {
	if e != nil {
		e.stopOnce.Do(func() {
			e.closed.Store(true)
			close(e.stopCh)
			e.wg.Wait()
		})
	}
	return nil
}

func (e *Exporter) emitBatchContext(ctx context.Context, batch []SpanEvent) {
	if len(batch) == 0 {
		return
	}
	spans := make([]map[string]any, len(batch))
	for i, span := range batch {
		statusCode := 1 // STATUS_CODE_OK
		if span.StatusCode >= 500 {
			statusCode = 2 // STATUS_CODE_ERROR
		}
		kind := span.Kind
		if kind == 0 {
			kind = SpanKindServer
		}
		// Internal spans report status through bastion.error.code, not an
		// HTTP response attribute.
		httpStatus := span.StatusCode
		if kind != SpanKindServer {
			httpStatus = 0
		}
		// OTLP/JSON encodes 64-bit integers as decimal strings.
		item := map[string]any{
			"traceId":           span.TraceID,
			"spanId":            span.SpanID,
			"name":              span.Name,
			"kind":              kind,
			"startTimeUnixNano": strconv.FormatInt(span.StartTime.UnixNano(), 10),
			"endTimeUnixNano":   strconv.FormatInt(span.StartTime.Add(span.Duration).UnixNano(), 10),
			"status":            map[string]any{"code": statusCode},
		}
		if span.ParentSpanID != "" {
			item["parentSpanId"] = span.ParentSpanID
		}
		if len(span.Attributes) > 0 || httpStatus > 0 {
			attrs := make([]map[string]any, 0, len(span.Attributes)+1)
			if httpStatus > 0 {
				attrs = append(attrs, map[string]any{"key": "http.response.status_code", "value": map[string]any{"intValue": httpStatus}})
			}
			for k, v := range span.Attributes {
				attrs = append(attrs, map[string]any{"key": k, "value": otlpAttrValue(v)})
			}
			item["attributes"] = attrs
		}
		spans[i] = item
	}
	resource := e.resource
	if resource == nil {
		resource = resourceAttributes(ExporterOptions{})
	}
	payload, err := json.Marshal(map[string]any{"resourceSpans": []map[string]any{{
		"resource":   map[string]any{"attributes": resource},
		"scopeSpans": []map[string]any{{"scope": map[string]any{"name": "github.com/andylaijianbo/bastionsql"}, "spans": spans}},
	}}})
	if err != nil {
		slog.Warn("otlp span export failed", "stage", "marshal", "error", err)
		return
	}
	reqCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, e.endpoint, bytes.NewReader(payload))
	if err != nil {
		slog.Warn("otlp span export failed", "stage", "request", "error", err)
		return
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range e.headers {
		req.Header.Set(k, v)
	}
	resp, err := e.client.Do(req)
	if err != nil {
		e.failed.Add(1)
		slog.Warn("otlp span export failed", "stage", "send", "error", err)
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		e.failed.Add(1)
		slog.Warn("otlp span export rejected", "stage", "response", "status", resp.StatusCode)
	}
}

func (e *Exporter) loop() {
	defer e.wg.Done()
	const (
		maxBatch     = 32
		lingerWindow = 100 * time.Millisecond
	)
	batch := make([]SpanEvent, 0, maxBatch)
	linger := time.NewTimer(lingerWindow)
	if !linger.Stop() {
		select {
		case <-linger.C:
		default:
		}
	}
	defer linger.Stop()
	armed := false
	flush := func(ctx context.Context) {
		if armed {
			if !linger.Stop() {
				select {
				case <-linger.C:
				default:
				}
			}
			armed = false
		}
		if len(batch) == 0 {
			return
		}
		e.emitBatchContext(ctx, batch)
		batch = batch[:0]
	}
	drain := func() {
		for len(batch) < maxBatch {
			select {
			case s := <-e.ch:
				batch = append(batch, s)
			default:
				return
			}
		}
	}
	for {
		select {
		case span := <-e.ch:
			batch = append(batch, span)
			drain()
			if len(batch) >= maxBatch {
				flush(context.Background())
			} else if !armed {
				linger.Reset(lingerWindow)
				armed = true
			}
		case <-linger.C:
			armed = false
			drain()
			flush(context.Background())
		case <-e.stopCh:
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			for (len(e.ch) > 0 || len(batch) > 0) && shutdownCtx.Err() == nil {
				drain()
				flush(shutdownCtx)
			}
			return
		}
	}
}

func otlpAttrValue(v any) map[string]any {
	switch tv := v.(type) {
	case bool:
		return map[string]any{"boolValue": tv}
	case int:
		return map[string]any{"intValue": tv}
	case int64:
		return map[string]any{"intValue": tv}
	case float64:
		return map[string]any{"doubleValue": tv}
	case string:
		return map[string]any{"stringValue": tv}
	default:
		b, _ := json.Marshal(tv)
		return map[string]any{"stringValue": string(b)}
	}
}

func FromContext(ctx context.Context) TraceContext {
	if ctx != nil {
		if tc, ok := ctx.Value(traceContextKey).(TraceContext); ok && tc.TraceID != "" {
			return tc
		}
	}
	return TraceContext{TraceID: ids.Hex(16), SpanID: ids.Hex(8), Flags: "01"}
}

func ParseTraceparent(header string) (TraceContext, bool) {
	p := strings.Split(strings.TrimSpace(header), "-")
	if len(p) != 4 || p[0] != "00" || !isHexAll(p[1], 32) || !isHexAll(p[2], 16) || !isHexAll(p[3], 2) ||
		strings.Count(p[1], "0") == 32 || strings.Count(p[2], "0") == 16 {
		return TraceContext{}, false
	}
	return TraceContext{TraceID: strings.ToLower(p[1]), SpanID: ids.Hex(8), ParentSpanID: strings.ToLower(p[2]), Flags: strings.ToLower(p[3])}, true
}

func isHexAll(s string, n int) bool {
	if len(s) != n {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func Middleware(exp *Exporter) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now().UTC()
			tc, ok := ParseTraceparent(r.Header.Get("traceparent"))
			if !ok {
				tc = TraceContext{TraceID: ids.Hex(16), SpanID: ids.Hex(8), Flags: "01"}
			}
			w.Header().Set("traceparent", "00-"+tc.TraceID+"-"+tc.SpanID+"-"+tc.Flags)
			rec := RecordResponse(w)
			next.ServeHTTP(rec, r.WithContext(withExporter(context.WithValue(r.Context(), traceContextKey, tc), exp)))
			if exp != nil {
				spanName := r.URL.Path
				if rc := chi.RouteContext(r.Context()); rc != nil {
					if pat := rc.RoutePattern(); pat != "" {
						spanName = pat
					}
				}
				exp.Emit(SpanEvent{TraceID: tc.TraceID, SpanID: tc.SpanID, ParentSpanID: tc.ParentSpanID, Name: r.Method + " " + spanName, StartTime: start, Duration: time.Since(start), StatusCode: rec.Status()})
			}
		})
	}
}
