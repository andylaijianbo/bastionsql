package mcptransport

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
)

// MaxRPCBodyBytes caps an MCP request body.
const MaxRPCBodyBytes int64 = 2 * 1024 * 1024

// Response is the JSON-RPC envelope WriteFailure uses for failures that
// happen before a request reaches the MCP SDK (authentication).
type Response struct {
	JSONRPC string `json:"jsonrpc"`
	ID      any    `json:"id"`
	Result  any    `json:"result,omitempty"`
	Error   any    `json:"error,omitempty"`
}

func ToolOK(payload any) map[string]any {
	b, _ := json.Marshal(payload)
	return map[string]any{
		"content":           []map[string]any{{"type": "text", "text": string(b)}},
		"structuredContent": json.RawMessage(b),
		"isError":           false,
	}
}

// ToolError renders err as a tools/call result with isError: true. A
// BastionError keeps its code and client-safe message. Any other error is an
// unclassified server-side failure whose text may carry driver, store or
// network detail, so the client gets the same generic internal error MapError
// produces for a 500 while the cause is logged. A 5xx-coded BastionError is
// logged too; its Cause never reaches the client. When the error carries no
// trace ID, the context's is used.
func ToolError(ctx context.Context, err error, includeTrace bool) map[string]any {
	be, ok := berr.AsBastionError(err)
	if !ok {
		be = berr.New(berr.CodeExecutionFailed, "Internal server error")
	}
	if be.TraceID == "" {
		be.TraceID = observability.FromContext(ctx).TraceID
	}
	status := be.HTTPStatus
	if status == 0 {
		status = berr.StatusFor(be.Code)
	}
	if status >= http.StatusInternalServerError {
		logServerError(be.TraceID, status, err)
	}
	if includeTrace {
		return map[string]any{
			"content":     []map[string]any{{"type": "text", "text": fmt.Sprintf("%s: %s (Trace: %s)", be.Code, be.Message, be.TraceID)}},
			"isError":     true,
			"traceId":     be.TraceID,
			"remediation": map[string]any{"code": be.Code, "retryable": be.Retryable, "action": be.Action, "remediationHint": be.RemediationHint, "details": be.Details},
		}
	}
	b, _ := json.Marshal(be)
	return map[string]any{"content": []map[string]any{{"type": "text", "text": string(b)}}, "isError": true}
}

func StringSliceArg(args map[string]any, key string) []string {
	raw, ok := args[key].([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		if s, ok := item.(string); ok {
			out = append(out, strings.TrimSpace(s))
		}
	}
	return out
}
