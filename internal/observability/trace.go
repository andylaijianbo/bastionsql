package observability

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/andylaijianbo/bastionsql/internal/kernel/ids"
	"github.com/go-chi/chi/v5"
)

type ctxKey string

const traceContextKey ctxKey = "bastion_trace"

type TraceContext struct{ TraceID, SpanID, ParentSpanID, Flags string }

type SpanEvent struct {
	TraceID      string         `json:"traceId"`
	SpanID       string         `json:"spanId"`
	ParentSpanID string         `json:"parentSpanId,omitempty"`
	Name         string         `json:"name"`
	StartTime    time.Time      `json:"startTime"`
	DurationMs   int64          `json:"durationMs"`
	StatusCode   int            `json:"statusCode"`
	Attributes   map[string]any `json:"attributes,omitempty"`
}

type Exporter struct {
	endpoint string
	client   *http.Client
	ch       chan SpanEvent
	dropped  atomic.Uint64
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

func NewExporter(endpoint string) *Exporter {
	e := &Exporter{endpoint: strings.TrimSpace(endpoint), client: &http.Client{Timeout: 2 * time.Second}, ch: make(chan SpanEvent, 256), stopCh: make(chan struct{})}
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

func (e *Exporter) emitBatch(batch []SpanEvent) {
	e.emitBatchContext(context.Background(), batch)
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
		item := map[string]any{
			"traceId":           span.TraceID,
			"spanId":            span.SpanID,
			"name":              span.Name,
			"startTimeUnixNano": span.StartTime.UnixNano(),
			"endTimeUnixNano":   span.StartTime.Add(time.Duration(span.DurationMs) * time.Millisecond).UnixNano(),
			"status":            map[string]any{"code": statusCode},
		}
		if span.ParentSpanID != "" {
			item["parentSpanId"] = span.ParentSpanID
		}
		if len(span.Attributes) > 0 || span.StatusCode > 0 {
			attrs := make([]map[string]any, 0, len(span.Attributes)+1)
			if span.StatusCode > 0 {
				attrs = append(attrs, map[string]any{"key": "http.response.status_code", "value": map[string]any{"intValue": span.StatusCode}})
			}
			for k, v := range span.Attributes {
				attrs = append(attrs, map[string]any{"key": k, "value": otlpAttrValue(v)})
			}
			item["attributes"] = attrs
		}
		spans[i] = item
	}
	payload, err := json.Marshal(map[string]any{"resourceSpans": []map[string]any{{"scopeSpans": []map[string]any{{"spans": spans}}}}})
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
	resp, err := e.client.Do(req)
	if err != nil {
		slog.Warn("otlp span export failed", "stage", "send", "error", err)
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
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
			next.ServeHTTP(rec, r.WithContext(context.WithValue(r.Context(), traceContextKey, tc)))
			if exp != nil {
				spanName := r.URL.Path
				if rc := chi.RouteContext(r.Context()); rc != nil {
					if pat := rc.RoutePattern(); pat != "" {
						spanName = pat
					}
				}
				exp.Emit(SpanEvent{TraceID: tc.TraceID, SpanID: tc.SpanID, ParentSpanID: tc.ParentSpanID, Name: r.Method + " " + spanName, StartTime: start, DurationMs: time.Since(start).Milliseconds(), StatusCode: rec.Status()})
			}
		})
	}
}
