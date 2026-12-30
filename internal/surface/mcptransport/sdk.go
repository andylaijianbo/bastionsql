package mcptransport

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
)

// NewHTTPHandler serves MCP Streamable HTTP with the official SDK.
//
// The transport is stateless: every POST is a complete exchange and no
// Mcp-Session-Id is issued, so any data-plane replica can answer any request
// and nothing has to be shared between them. GET and DELETE are answered with
// 405 by the SDK, which is how a stateless server tells a client it offers no
// standalone notification stream. Responses are application/json, except
// for a call that carries _meta.progressToken: that one is answered with a
// text/event-stream holding its notifications/progress messages and then the
// response, because a JSON response has nowhere to put notifications.
//
// When the client abandons a call (it cancels the request or closes the
// connection), the tool handler's context is cancelled, so the datasource
// query stops; see withRequestCancel.
//
// getServer is called once per request, after authentication, and returns the
// server holding that caller's tools and resources. Cross-origin browser
// requests are rejected (Sec-Fetch-Site / Origin) unless they come from one of
// trustedOrigins (BASTION_CORS_ORIGINS, e.g. the Workbench on a split control
// plane); "*" disables the check. Requests that reach a loopback listener with
// a non-loopback Host are rejected by the SDK's DNS rebinding protection.
func NewHTTPHandler(getServer func(*http.Request) *mcp.Server, trustedOrigins []string) http.Handler {
	opts := func(jsonResponse bool) *mcp.StreamableHTTPOptions {
		return &mcp.StreamableHTTPOptions{
			Stateless:                    true,
			JSONResponse:                 jsonResponse,
			MaxRequestBodyBytes:          MaxRPCBodyBytes,
			PropagateRequestCancellation: true,
		}
	}
	jsonH := mcp.NewStreamableHTTPHandler(getServer, opts(true))
	sseH := mcp.NewStreamableHTTPHandler(getServer, opts(false))
	h := withHTTPRequestContext(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if wantsProgress(r) {
			sseH.ServeHTTP(w, r)
			return
		}
		jsonH.ServeHTTP(w, r)
	}))
	protection := http.NewCrossOriginProtection()
	for _, o := range trustedOrigins {
		if o == "*" {
			return h
		}
		if err := protection.AddTrustedOrigin(o); err != nil {
			slog.Warn("ignoring invalid CORS origin for MCP cross-origin protection", "origin", o, "error", err)
		}
	}
	return protection.Handler(h)
}

// Features selects the optional capabilities a server advertises next to tools.
type Features struct {
	Resources, Prompts bool
}

// NewServer returns an MCP server that advertises only what BastionSQL
// implements: tools and the selected features, without list-change
// notifications (the stateless transport has no stream to deliver them on)
// and without resource subscriptions.
func NewServer(name, version, instructions string, f Features) *mcp.Server {
	if strings.TrimSpace(version) == "" {
		version = "dev"
	}
	caps := &mcp.ServerCapabilities{Tools: &mcp.ToolCapabilities{ListChanged: false}}
	if f.Resources {
		caps.Resources = &mcp.ResourceCapabilities{ListChanged: false, Subscribe: false}
	}
	if f.Prompts {
		caps.Prompts = &mcp.PromptCapabilities{ListChanged: false}
	}
	return mcp.NewServer(&mcp.Implementation{Name: name, Version: version}, &mcp.ServerOptions{
		Instructions: instructions,
		Capabilities: caps,
		PageSize:     100,
	})
}

// WithRequestValues returns ctx with the values of reqCtx layered on top. The
// SDK runs handlers on its own context, so per-request values set by HTTP
// middleware (trace context, authenticated caller, client IP) are carried over
// explicitly while cancellation still follows ctx.
func WithRequestValues(ctx, reqCtx context.Context) context.Context {
	return valuesContext{Context: ctx, values: reqCtx}
}

type valuesContext struct {
	context.Context
	values context.Context
}

func (c valuesContext) Value(key any) any {
	if v := c.values.Value(key); v != nil {
		return v
	}
	return c.Context.Value(key)
}

// ToolHandler adapts a BastionSQL tool function to the SDK. It decodes the
// arguments object, layers the HTTP request's values (reqCtx) onto the SDK
// context, and converts the ToolOK/ToolError map. Malformed arguments are an
// in-band BASTION_VALIDATION_FAILED result.
func ToolHandler(reqCtx context.Context, includeTrace bool, fn func(ctx context.Context, args map[string]any) map[string]any) mcp.ToolHandler {
	return func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		args, err := DecodeToolArguments(req.Params.Arguments)
		if err != nil {
			return CallToolResult(ToolError(reqCtx, err, includeTrace)), nil
		}
		return CallToolResult(fn(WithRequestValues(ctx, reqCtx), args)), nil
	}
}

// SharedToolHandler is ToolHandler for a server shared by every request. The
// SDK derives a stateless session's handler context from the HTTP request
// context (Server.Connect receives r.Context() and jsonrpc2 keeps its values),
// so per-request values set by HTTP middleware are read from ctx itself and
// nothing request-scoped is captured when the tool is registered. fn's ctx is
// cancelled when the client abandons the call and carries the call's progress
// reporter (see Progress).
func SharedToolHandler(includeTrace bool, fn func(ctx context.Context, args map[string]any) map[string]any) mcp.ToolHandler {
	return func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		ctx, cancel := withRequestCancel(ctx)
		defer cancel()
		ctx = withProgress(ctx, req)
		args, err := DecodeToolArguments(req.Params.Arguments)
		if err != nil {
			return CallToolResult(ToolError(ctx, err, includeTrace)), nil
		}
		return CallToolResult(fn(ctx, args)), nil
	}
}

// maxExactFloatInt is 2^53: integers beyond it do not survive a float64.
const maxExactFloatInt = 1 << 53

// DecodeToolArguments decodes a tools/call arguments object. Numbers decode
// to float64 as with json.Unmarshal, except integers whose magnitude exceeds
// 2^53, which stay json.Number so their exact digits reach parameter
// coercion instead of being rounded.
func DecodeToolArguments(raw json.RawMessage) (map[string]any, error) {
	args := map[string]any{}
	if len(raw) == 0 {
		return args, nil
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&args); err != nil {
		return nil, errInvalidArguments()
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, errInvalidArguments()
	}
	for k, v := range args {
		args[k] = normalizeNumbers(v)
	}
	return args, nil
}

func errInvalidArguments() error {
	return berr.New(berr.CodeValidationFailed, "Tool arguments must be a JSON object")
}

func normalizeNumbers(v any) any {
	switch t := v.(type) {
	case json.Number:
		if i, err := strconv.ParseInt(string(t), 10, 64); err == nil && (i > maxExactFloatInt || i < -maxExactFloatInt) {
			return t
		}
		f, err := strconv.ParseFloat(string(t), 64)
		if err != nil {
			return t
		}
		return f
	case map[string]any:
		for k, e := range t {
			t[k] = normalizeNumbers(e)
		}
	case []any:
		for i, e := range t {
			t[i] = normalizeNumbers(e)
		}
	}
	return v
}

// CallToolResult converts the map produced by ToolOK or ToolError into an SDK
// result. Tool failures stay in-band (isError: true) so the model can read and
// correct them; the structured error (code, retryable, action, remediation
// hint, trace ID) is returned as structuredContent.error.
func CallToolResult(m map[string]any) *mcp.CallToolResult {
	res := &mcp.CallToolResult{}
	res.IsError, _ = m["isError"].(bool)
	if items, ok := m["content"].([]map[string]any); ok {
		for _, item := range items {
			if text, ok := item["text"].(string); ok {
				res.Content = append(res.Content, &mcp.TextContent{Text: text})
			}
		}
	}
	if sc, ok := m["structuredContent"]; ok {
		res.StructuredContent = sc
	}
	if res.IsError {
		if rem, ok := m["remediation"].(map[string]any); ok {
			errObj := make(map[string]any, len(rem)+1)
			for k, v := range rem {
				errObj[k] = v
			}
			if tid, ok := m["traceId"].(string); ok && tid != "" {
				errObj["traceId"] = tid
			}
			res.StructuredContent = map[string]any{"error": errObj}
		}
	}
	if res.Content == nil {
		res.Content = []mcp.Content{}
	}
	return res
}

// ProtocolError converts err into a JSON-RPC protocol error with the same code
// and error.data as MapError, for requests that fail outside a tool call
// (tools/list, resources/list, resources/read). A 5xx is logged with its cause,
// which never reaches the client.
func ProtocolError(ctx context.Context, method string, err error) error {
	status, rpcErr := MapError(err)
	traceID := observability.FromContext(ctx).TraceID
	if rpcErr.Data.TraceID == "" {
		rpcErr.Data.TraceID = traceID
	}
	if status >= http.StatusInternalServerError {
		logServerError(traceID, status, err, "rpc_method", method)
	}
	data, _ := json.Marshal(rpcErr.Data)
	return &jsonrpc.Error{Code: int64(rpcErr.Code), Message: rpcErr.Message, Data: data}
}

// BoolPtr returns a pointer to b, for optional ToolAnnotations hints.
func BoolPtr(b bool) *bool { return &b }

// maxPromptArgLen bounds a prompt argument echoed into prompt text.
const maxPromptArgLen = 200

// PromptArg returns the named prompts/get argument with whitespace collapsed
// and its length capped, ready to echo into prompt text.
func PromptArg(req *mcp.GetPromptRequest, name string) string {
	if req == nil || req.Params == nil {
		return ""
	}
	v := strings.Join(strings.Fields(req.Params.Arguments[name]), " ")
	if r := []rune(v); len(r) > maxPromptArgLen {
		v = string(r[:maxPromptArgLen])
	}
	return v
}
