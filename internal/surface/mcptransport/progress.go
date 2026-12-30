package mcptransport

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"sync"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Progress reports that the tool call running on ctx reached progress of
// total (0 when unknown) with a short stage message such as "executing
// query". It is a no-op unless the client sent _meta.progressToken. Values
// that do not increase are dropped, as the spec requires progress to grow,
// and a failed notification never fails the call. Messages must name stages
// only: no parameter values, rows or secrets.
func Progress(ctx context.Context, progress, total float64, message string) {
	if r, _ := ctx.Value(progressCtxKey{}).(*progressReporter); r != nil {
		r.report(ctx, progress, total, message)
	}
}

type progressCtxKey struct{}

type progressReporter struct {
	session *mcp.ServerSession
	token   any

	mu   sync.Mutex
	last float64
	sent bool
}

func (r *progressReporter) report(ctx context.Context, progress, total float64, message string) {
	r.mu.Lock()
	if r.sent && progress <= r.last {
		r.mu.Unlock()
		return
	}
	r.last, r.sent = progress, true
	r.mu.Unlock()
	// ctx carries the SDK's request ID, which routes the notification to
	// this request's SSE response stream.
	_ = r.session.NotifyProgress(ctx, &mcp.ProgressNotificationParams{ProgressToken: r.token, Progress: progress, Total: total, Message: message})
}

// withProgress returns ctx with a reporter for req's progress token, or ctx
// unchanged when the client asked for no progress.
func withProgress(ctx context.Context, req *mcp.CallToolRequest) context.Context {
	if req == nil || req.Params == nil {
		return ctx
	}
	token := req.Params.GetProgressToken()
	sess, ok := req.GetSession().(*mcp.ServerSession)
	if token == nil || !ok || sess == nil {
		return ctx
	}
	return context.WithValue(ctx, progressCtxKey{}, &progressReporter{session: sess, token: token})
}

// httpRequestCtxKey holds the HTTP request context of a /mcp or /mcp-author
// POST. The SDK hides that context's cancellation from handlers of protocol
// versions before 2026-07-28 (jsonrpc2 wraps it so Done never fires, and the
// session waits for handlers before closing), so a client that gives up on a
// call would otherwise leave the query running. withRequestCancel restores it.
type httpRequestCtxKey struct{}

func withHTTPRequestContext(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		next.ServeHTTP(w, r.WithContext(context.WithValue(ctx, httpRequestCtxKey{}, ctx)))
	})
}

// withRequestCancel returns a context cancelled when ctx is or when the HTTP
// request that carried the call ends (client disconnect or aborted request).
// In a stateless exchange the request outlives the handler, since the
// response is written on it, so this only fires when the client went away.
func withRequestCancel(ctx context.Context) (context.Context, context.CancelFunc) {
	httpCtx, _ := ctx.Value(httpRequestCtxKey{}).(context.Context)
	if httpCtx == nil {
		return ctx, func() {}
	}
	ctx, cancel := context.WithCancelCause(ctx)
	stop := context.AfterFunc(httpCtx, func() { cancel(context.Cause(httpCtx)) })
	return ctx, func() { stop(); cancel(context.Canceled) }
}

// wantsProgress reports whether the POST body is a single JSON-RPC call that
// carries _meta.progressToken. The body is restored for the SDK. A body over
// MaxRPCBodyBytes is left for the SDK to reject with 413.
func wantsProgress(r *http.Request) bool {
	if r.Method != http.MethodPost || r.Body == nil {
		return false
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, MaxRPCBodyBytes+1))
	if err != nil || int64(len(body)) > MaxRPCBodyBytes {
		r.Body = readCloser{io.MultiReader(bytes.NewReader(body), r.Body), r.Body}
		return false
	}
	_ = r.Body.Close()
	r.Body = io.NopCloser(bytes.NewReader(body))
	var msg struct {
		ID     json.RawMessage `json:"id"`
		Params struct {
			Meta map[string]json.RawMessage `json:"_meta"`
		} `json:"params"`
	}
	if json.Unmarshal(body, &msg) != nil || len(msg.ID) == 0 || string(msg.ID) == "null" {
		return false
	}
	tok := msg.Params.Meta["progressToken"]
	return len(tok) > 0 && string(tok) != "null"
}

type readCloser struct {
	io.Reader
	io.Closer
}
