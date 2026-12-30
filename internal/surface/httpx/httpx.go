package httpx

import (
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
)

const DefaultMaxJSONBytes int64 = 2 * 1024 * 1024

func WriteJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func WriteError(w http.ResponseWriter, r *http.Request, err error) {
	if err == nil {
		return
	}
	var mbe *http.MaxBytesError
	if errors.As(err, &mbe) {
		be := berr.New(berr.CodeValidationFailed, "Request payload exceeds size limit")
		if r != nil {
			be.TraceID = observability.FromContext(r.Context()).TraceID
		}
		if be.TraceID != "" {
			w.Header().Set("X-Bastion-Trace-Id", be.TraceID)
		}
		writeProblem(w, r, http.StatusRequestEntityTooLarge, be)
		return
	}
	be, ok := berr.AsBastionError(err)
	if !ok {
		if r != nil {
			slog.Error("unhandled server error", "trace_id", observability.FromContext(r.Context()).TraceID, "method", r.Method, "path", r.URL.Path, "error", err)
		}
		be = berr.New(berr.CodeExecutionFailed, "Internal server error")
	}
	if r != nil && be.TraceID == "" {
		be.TraceID = observability.FromContext(r.Context()).TraceID
	}
	if be.TraceID != "" {
		w.Header().Set("X-Bastion-Trace-Id", be.TraceID)
	}
	if ok && be.HTTPStatus >= http.StatusInternalServerError && r != nil {
		// Server-side failures reported as structured errors are logged too, with
		// the wrapped cause the response body does not carry.
		attrs := []any{"trace_id", be.TraceID, "method", r.Method, "path", r.URL.Path, "code", be.Code, "message", be.Message}
		if be.Cause != nil {
			attrs = append(attrs, "cause", be.Cause)
		}
		slog.Error("server error response", attrs...)
	}
	if be.HTTPStatus == http.StatusTooManyRequests {
		w.Header().Set("Retry-After", "5")
		if be.Details != nil {
			if retry, ok := be.Details["retryAfterSec"]; ok {
				w.Header().Set("Retry-After", fmt.Sprint(retry))
			}
			limit, hasLimit := be.Details["limitPerMin"]
			if !hasLimit {
				limit, hasLimit = be.Details["limit"]
			}
			if hasLimit {
				w.Header().Set("X-RateLimit-Limit", fmt.Sprint(limit))
				w.Header().Set("X-RateLimit-Remaining", "0")
			}
			if rst, ok := be.Details["resetUnix"]; ok {
				w.Header().Set("X-RateLimit-Reset", fmt.Sprint(rst))
			}
			if window, ok := be.Details["window"]; ok {
				w.Header().Set("X-Bastion-Quota-Window", fmt.Sprint(window))
			}
		}
	}
	writeProblem(w, r, be.HTTPStatus, be)
}

// ProblemTypeBase is the documentation page whose anchors identify each
// BASTION_* error code; a problem "type" is ProblemTypeBase + "#" + lower(code).
const ProblemTypeBase = "https://github.com/andylaijianbo/bastionsql/blob/main/docs/errors.md"

// ProblemContentType is the RFC 9457 media type of every error response.
const ProblemContentType = "application/problem+json"

// Problem is an RFC 9457 problem details object. The standard members (type,
// title, status, detail, instance) are followed by BastionSQL extension
// members: the BASTION_* code, whether a retry can succeed, the suggested next
// action, a remediation hint, the trace ID and structured details. BastionSQL
// 2.0 removed the legacy {"error": {...}} envelope from HTTP error bodies.
type Problem struct {
	Type            string         `json:"type"`
	Title           string         `json:"title"`
	Status          int            `json:"status"`
	Detail          string         `json:"detail,omitempty"`
	Instance        string         `json:"instance,omitempty"`
	Code            string         `json:"code"`
	Retryable       bool           `json:"retryable"`
	Action          string         `json:"action,omitempty"`
	RemediationHint string         `json:"remediationHint,omitempty"`
	TraceID         string         `json:"traceId,omitempty"`
	Details         map[string]any `json:"details,omitempty"`
}

// NewProblem builds the RFC 9457 body for be with the given HTTP status.
func NewProblem(r *http.Request, status int, be *berr.BastionError) Problem {
	p := Problem{
		Type:   ProblemTypeBase + "#" + strings.ToLower(be.Code),
		Title:  http.StatusText(status),
		Status: status, Detail: be.Message,
		Code: be.Code, Retryable: be.Retryable, Action: be.Action, RemediationHint: be.RemediationHint,
		TraceID: be.TraceID, Details: be.Details,
	}
	if r != nil && r.URL != nil {
		p.Instance = r.URL.Path
	}
	return p
}

func writeProblem(w http.ResponseWriter, r *http.Request, status int, be *berr.BastionError) {
	w.Header().Set("Content-Type", ProblemContentType)
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(NewProblem(r, status, be))
}

func SecurityAndCORSMiddleware(corsOrigins string) func(http.Handler) http.Handler {
	allowAll := false
	allowed := map[string]bool{}
	for _, o := range text.SplitCSV(corsOrigins) {
		if o == "*" {
			allowAll = true
		} else {
			allowed[o] = true
		}
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("X-Frame-Options", "DENY")
			w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
			w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'")

			origin := strings.TrimSpace(r.Header.Get("Origin"))
			if origin != "" && (allowAll || allowed[origin]) {
				if allowAll {
					w.Header().Set("Access-Control-Allow-Origin", "*")
				} else {
					w.Header().Set("Access-Control-Allow-Origin", origin)
					w.Header().Add("Vary", "Origin")
					w.Header().Set("Access-Control-Allow-Credentials", "true")
				}
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
				w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Idempotency-Key, X-Bastion-CSRF, X-Delegated-User-Token, X-Approval-Ticket, X-Agent-Session-Id, X-Bastion-Expected-Release, X-Bastion-Expected-Consumer, MCP-Protocol-Version, Mcp-Session-Id")
				w.Header().Set("Access-Control-Expose-Headers", "X-Bastion-Trace-Id, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After")
				w.Header().Set("Access-Control-Max-Age", "600")
				if r.Method == http.MethodOptions {
					w.WriteHeader(http.StatusNoContent)
					return
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}

var gzipPool = sync.Pool{
	New: func() any {
		gw, _ := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
		return gw
	},
}

const minGzipBytes = 128

type gzipResponseWriter struct {
	http.ResponseWriter
	gw      *gzip.Writer
	buf     []byte
	status  int
	decided bool
	bypass  bool
	useGzip bool
}

func (g *gzipResponseWriter) Unwrap() http.ResponseWriter { return g.ResponseWriter }

func (g *gzipResponseWriter) initDecide(status int) {
	if g.decided {
		return
	}
	g.decided = true
	g.status = status
	ct := strings.ToLower(g.Header().Get("Content-Type"))
	if status == http.StatusNoContent || status == http.StatusNotModified || status < 200 ||
		strings.Contains(ct, "text/event-stream") || g.Header().Get("Content-Encoding") != "" ||
		strings.HasPrefix(ct, "application/zip") || strings.HasPrefix(ct, "application/gzip") ||
		strings.HasPrefix(ct, "image/") || strings.HasPrefix(ct, "font/woff2") {
		g.bypass = true
	}
}

func (g *gzipResponseWriter) startGzip() {
	if g.useGzip || g.bypass {
		return
	}
	g.useGzip = true
	g.Header().Del("Content-Length")
	g.Header().Set("Content-Encoding", "gzip")
	g.Header().Add("Vary", "Accept-Encoding")
	if g.status != 0 {
		g.ResponseWriter.WriteHeader(g.status)
	}
	gw := gzipPool.Get().(*gzip.Writer)
	gw.Reset(g.ResponseWriter)
	g.gw = gw
}

func (g *gzipResponseWriter) WriteHeader(status int) {
	g.initDecide(status)
	if g.bypass {
		g.ResponseWriter.WriteHeader(status)
	}
}

func (g *gzipResponseWriter) Write(p []byte) (int, error) {
	if !g.decided {
		g.initDecide(http.StatusOK)
	}
	if g.bypass {
		return g.ResponseWriter.Write(p)
	}
	if g.useGzip && g.gw != nil {
		return g.gw.Write(p)
	}
	g.buf = append(g.buf, p...)
	if len(g.buf) >= minGzipBytes {
		g.startGzip()
		_, err := g.gw.Write(g.buf)
		g.buf = nil
		if err != nil {
			return 0, err
		}
	}
	return len(p), nil
}

func (g *gzipResponseWriter) flushPending() {
	if len(g.buf) > 0 && !g.useGzip {
		if g.status != 0 {
			g.ResponseWriter.WriteHeader(g.status)
		}
		_, _ = g.ResponseWriter.Write(g.buf)
		g.buf = nil
	} else if g.decided && !g.useGzip && !g.bypass && g.status != 0 {
		g.ResponseWriter.WriteHeader(g.status)
	}
}

func (g *gzipResponseWriter) Flush() {
	if len(g.buf) > 0 && !g.useGzip && !g.bypass {
		g.startGzip()
		_, _ = g.gw.Write(g.buf)
		g.buf = nil
	}
	if g.gw != nil {
		_ = g.gw.Flush()
	}
	if f, ok := g.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func GzipMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(strings.ToLower(r.Header.Get("Accept-Encoding")), "gzip") ||
			strings.HasPrefix(r.URL.Path, "/api/v1/events") ||
			r.URL.Path == "/metrics" {
			next.ServeHTTP(w, r)
			return
		}
		grw := &gzipResponseWriter{ResponseWriter: w}
		defer func() {
			grw.flushPending()
			if grw.gw != nil {
				_ = grw.gw.Close()
				grw.gw.Reset(io.Discard)
				gzipPool.Put(grw.gw)
			}
		}()
		next.ServeHTTP(grw, r)
	})
}

func DecodeJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxJSONBytes
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	return json.NewDecoder(r.Body).Decode(dst)
}

func ExtractBearerToken(r *http.Request) string {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		return strings.TrimSpace(auth[7:])
	}
	return ""
}

// RequestScheme returns "https" when the request arrived over TLS or, if
// trustProxy is enabled, when the first X-Forwarded-Proto entry is "https".
func RequestScheme(r *http.Request, trustProxy bool) string {
	if r == nil {
		return "http"
	}
	if r.TLS != nil {
		return "https"
	}
	if trustProxy {
		if protos := text.SplitCSV(r.Header.Get("X-Forwarded-Proto")); len(protos) > 0 && strings.EqualFold(protos[0], "https") {
			return "https"
		}
	}
	return "http"
}

// MCPResourceAudiences lists the RFC 8707 resource identifiers accepted by the
// MCP surface (/mcp). BastionSQL 2.0 binds OAuth token audiences per surface so
// a token minted for the HTTP origin (/svc/*) cannot be replayed against /mcp.
// Each audience is "<base>/mcp" for every configured public base (or the request
// origin when none is configured); the bare origin is never included.
func MCPResourceAudiences(r *http.Request, trustProxy bool, publicBases ...string) []string {
	bases := audienceBases(r, trustProxy, publicBases...)
	out := make([]string, 0, len(bases))
	for _, base := range bases {
		out = append(out, base+"/mcp")
	}
	return out
}

// HTTPResourceAudiences lists the RFC 8707 resource identifiers accepted by the
// HTTP consumer surface (/svc/*). Only the bare configured public bases (or the
// request origin when none is configured) are accepted, never "<base>/mcp", so a
// token minted for MCP cannot be replayed against /svc/*.
func HTTPResourceAudiences(r *http.Request, trustProxy bool, publicBases ...string) []string {
	bases := audienceBases(r, trustProxy, publicBases...)
	out := make([]string, 0, len(bases))
	for _, base := range bases {
		out = append(out, base)
	}
	return out
}

// audienceBases resolves the public origins for audience validation. Configured
// public base URLs (BASTION_DATA_PLANE_URL) win over the request Host header so a
// forged Host cannot pass audience validation. Both helpers return non-nil
// slices because nil means "skip the check" to the engine.
func audienceBases(r *http.Request, trustProxy bool, publicBases ...string) []string {
	bases := []string{}
	for _, b := range publicBases {
		if b = strings.TrimRight(strings.TrimSpace(b), "/"); b != "" {
			bases = append(bases, b)
		}
	}
	if len(bases) > 0 {
		return bases
	}
	if origin := strings.TrimRight(RequestOrigin(r, trustProxy), "/"); origin != "" {
		bases = append(bases, origin)
	}
	return bases
}

// RequestOrigin returns "<scheme>://<host>" derived via RequestScheme.
func RequestOrigin(r *http.Request, trustProxy bool) string {
	if r == nil {
		return ""
	}
	return RequestScheme(r, trustProxy) + "://" + r.Host
}

func SetSessionCookie(w http.ResponseWriter, r *http.Request, name, value string, maxAge int, trustProxy ...bool) {
	tp := len(trustProxy) > 0 && trustProxy[0]
	isHTTPS := RequestScheme(r, tp) == "https"
	http.SetCookie(w, &http.Cookie{Name: name, Value: value, Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode, Secure: isHTTPS, MaxAge: maxAge})
}
