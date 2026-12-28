package mcptransport

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	berr "github.com/andylaijianbo/bastionsql/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/internal/observability"
)

// NewHTTPHandler serves MCP Streamable HTTP with the official SDK.
//
// The transport is stateless: every POST is a complete exchange and no
// Mcp-Session-Id is issued, so any data-plane replica can answer any request
// and nothing has to be shared between them. GET and DELETE are answered with
// 405 by the SDK, which is how a stateless server tells a client it offers no
// standalone notification stream. Responses are application/json.
//
// getServer is called once per request, after authentication, and returns the
// server holding that caller's tools and resources. Cross-origin browser
// requests are rejected (Sec-Fetch-Site / Origin) unless they come from one of
// trustedOrigins (BASTION_CORS_ORIGINS, e.g. the Workbench on a split control
// plane); "*" disables the check. Requests that reach a loopback listener with
// a non-loopback Host are rejected by the SDK's DNS rebinding protection.
func NewHTTPHandler(getServer func(*http.Request) *mcp.Server, trustedOrigins []string) http.Handler {
	h := mcp.NewStreamableHTTPHandler(getServer, &mcp.StreamableHTTPOptions{
		Stateless:                    true,
		JSONResponse:                 true,
		MaxRequestBodyBytes:          MaxRPCBodyBytes,
		PropagateRequestCancellation: true,
	})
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

// NewServer returns an MCP server that advertises only what BastionSQL
// implements: tools and resources, without list-change notifications (the
// stateless transport has no stream to deliver them on) and without resource
// subscriptions.
func NewServer(name, version, instructions string, resources bool) *mcp.Server {
	if strings.TrimSpace(version) == "" {
		version = "dev"
	}
	caps := &mcp.ServerCapabilities{Tools: &mcp.ToolCapabilities{ListChanged: false}}
	if resources {
		caps.Resources = &mcp.ResourceCapabilities{ListChanged: false, Subscribe: false}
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
		args := map[string]any{}
		if len(req.Params.Arguments) > 0 {
			if err := json.Unmarshal(req.Params.Arguments, &args); err != nil {
				return CallToolResult(ToolError(reqCtx, berr.New(berr.CodeValidationFailed, "Tool arguments must be a JSON object"), includeTrace)), nil
			}
		}
		return CallToolResult(fn(WithRequestValues(ctx, reqCtx), args)), nil
	}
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
