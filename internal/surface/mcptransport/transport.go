package mcptransport

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/surface/httpx"
)

const (
	MaxRPCBodyBytes       int64 = 2 * 1024 * 1024
	LatestProtocolVersion       = "2026-07-28"
)

var SupportedProtocolVersions = []string{"2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"}

type Request struct {
	JSONRPC string         `json:"jsonrpc"`
	ID      any            `json:"id,omitempty"`
	Method  string         `json:"method"`
	Params  map[string]any `json:"params,omitempty"`
}
type Response struct {
	JSONRPC string `json:"jsonrpc"`
	ID      any    `json:"id"`
	Result  any    `json:"result,omitempty"`
	Error   any    `json:"error,omitempty"`
}

// ServerInfo is the initialize result's serverInfo. The version is the build
// version; unversioned development builds report "dev".
func ServerInfo(name, version string) map[string]string {
	if strings.TrimSpace(version) == "" {
		version = "dev"
	}
	return map[string]string{"name": name, "version": version}
}

func NegotiateVersion(req string) string {
	for _, v := range SupportedProtocolVersions {
		if v == req {
			return v
		}
	}
	return LatestProtocolVersion
}
func ErrorResponse(id any, code int, msg string) *Response {
	return &Response{JSONRPC: "2.0", ID: id, Error: map[string]any{"code": code, "message": msg}}
}
func WriteError(w http.ResponseWriter, status int, id any, code int, msg string) {
	httpx.WriteJSON(w, status, ErrorResponse(id, code, msg))
}

func ReadRequest(w http.ResponseWriter, r *http.Request) (Request, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, MaxRPCBodyBytes)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			WriteError(w, http.StatusRequestEntityTooLarge, nil, -32600, "Request body exceeds 2 MiB limit")
		} else {
			WriteError(w, http.StatusBadRequest, nil, -32700, "Failed to read request body")
		}
		return Request{}, false
	}
	var req Request
	if json.Unmarshal(body, &req) != nil {
		WriteError(w, http.StatusBadRequest, nil, -32700, "Parse error")
		return Request{}, false
	}
	return req, true
}

func WriteResponse(w http.ResponseWriter, r *http.Request, resp *Response) {
	if resp == nil {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	if pv := r.Header.Get("MCP-Protocol-Version"); pv != "" {
		w.Header().Set("MCP-Protocol-Version", pv)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

func WriteSSEStub(w http.ResponseWriter, comment string) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprintf(w, ": %s\n\n", comment)
}

func ToolOK(payload any) map[string]any {
	b, _ := json.Marshal(payload)
	return map[string]any{
		"content":           []map[string]any{{"type": "text", "text": string(b)}},
		"structuredContent": json.RawMessage(b),
		"isError":           false,
	}
}

func ToolError(err error, includeTrace bool) map[string]any {
	if be, ok := berr.AsBastionError(err); ok {
		if includeTrace {
			return map[string]any{
				"content":     []map[string]any{{"type": "text", "text": fmt.Sprintf("%s: %s (Trace: %s)", be.Code, be.Message, be.TraceID)}},
				"isError":     true,
				"remediation": map[string]any{"code": be.Code, "retryable": be.Retryable, "action": be.Action, "remediationHint": be.RemediationHint, "details": be.Details},
			}
		}
		b, _ := json.Marshal(be)
		return map[string]any{"content": []map[string]any{{"type": "text", "text": string(b)}}, "isError": true}
	}
	return map[string]any{"content": []map[string]any{{"type": "text", "text": err.Error()}}, "isError": true}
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
