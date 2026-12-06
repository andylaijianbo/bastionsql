package observability

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"
)

type ctxKey string

const traceContextKey ctxKey = "bastion_trace"

// TraceContext carries W3C traceparent metadata through Go contexts.
type TraceContext struct {
	TraceID string
	SpanID  string
	Flags   string
}

type SpanEvent struct {
	TraceID    string         `json:"traceId"`
	SpanID     string         `json:"spanId"`
	Name       string         `json:"name"`
	StartTime  time.Time      `json:"startTime"`
	DurationMs int64          `json:"durationMs"`
	StatusCode int            `json:"statusCode"`
	Attributes map[string]any `json:"attributes,omitempty"`
}

// Exporter exports spans asynchronously to an OTLP-HTTP JSON endpoint without blocking requests.
type Exporter struct {
	endpoint string
	client   *http.Client
	ch       chan SpanEvent
	logger   *slog.Logger
}

func NewLogger() *slog.Logger {
	return slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	}))
}

func NewExporter(endpoint string, logger *slog.Logger) *Exporter {
	if logger == nil {
		logger = NewLogger()
	}
	e := &Exporter{
		endpoint: strings.TrimSpace(endpoint),
		client:   &http.Client{Timeout: 2 * time.Second},
		ch:       make(chan SpanEvent, 256),
		logger:   logger,
	}
	if e.endpoint != "" {
		go e.loop()
	}
	return e
}

func (e *Exporter) Emit(span SpanEvent) {
	if e == nil || e.endpoint == "" {
		return
	}
	select {
	case e.ch <- span:
	default:
		// Bounded non-blocking drop under backpressure
	}
}

func (e *Exporter) loop() {
	for span := range e.ch {
		payload, err := json.Marshal(map[string]any{
			"resourceSpans": []map[string]any{
				{
					"scopeSpans": []map[string]any{
						{
							"spans": []map[string]any{
								{
									"traceId":           span.TraceID,
									"spanId":            span.SpanID,
									"name":              span.Name,
									"startTimeUnixNano": span.StartTime.UnixNano(),
									"endTimeUnixNano":   span.StartTime.Add(time.Duration(span.DurationMs) * time.Millisecond).UnixNano(),
								},
							},
						},
					},
				},
			},
		})
		if err != nil {
			continue
		}
		req, err := http.NewRequest(http.MethodPost, e.endpoint, bytes.NewReader(payload))
		if err != nil {
			continue
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := e.client.Do(req)
		if err == nil {
			_ = resp.Body.Close()
		}
	}
}

func FromContext(ctx context.Context) TraceContext {
	if ctx == nil {
		return TraceContext{TraceID: newHex(16), SpanID: newHex(8), Flags: "01"}
	}
	if tc, ok := ctx.Value(traceContextKey).(TraceContext); ok && tc.TraceID != "" {
		return tc
	}
	return TraceContext{TraceID: newHex(16), SpanID: newHex(8), Flags: "01"}
}

func ParseTraceparent(header string) (TraceContext, bool) {
	parts := strings.Split(strings.TrimSpace(header), "-")
	if len(parts) != 4 || parts[0] != "00" || len(parts[1]) != 32 || len(parts[2]) != 16 || len(parts[3]) != 2 {
		return TraceContext{}, false
	}
	return TraceContext{TraceID: parts[1], SpanID: newHex(8), Flags: parts[3]}, true
}

// Middleware injects W3C traceparent context, sets response traceparent, and emits bounded OTLP spans.
func Middleware(exp *Exporter) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now().UTC()
			tc, ok := ParseTraceparent(r.Header.Get("traceparent"))
			if !ok {
				tc = TraceContext{TraceID: newHex(16), SpanID: newHex(8), Flags: "01"}
			}
			w.Header().Set("traceparent", "00-"+tc.TraceID+"-"+tc.SpanID+"-"+tc.Flags)

			rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
			ctx := context.WithValue(r.Context(), traceContextKey, tc)
			next.ServeHTTP(rec, r.WithContext(ctx))

			if exp != nil {
				exp.Emit(SpanEvent{
					TraceID:    tc.TraceID,
					SpanID:     tc.SpanID,
					Name:       r.Method + " " + r.URL.Path,
					StartTime:  start,
					DurationMs: time.Since(start).Milliseconds(),
					StatusCode: rec.status,
				})
			}
		})
	}
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (s *statusRecorder) WriteHeader(code int) {
	s.status = code
	s.ResponseWriter.WriteHeader(code)
}

func newHex(numBytes int) string {
	b := make([]byte, numBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
