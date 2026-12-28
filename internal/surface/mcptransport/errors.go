package mcptransport

import (
	"context"
	"log/slog"
	"net/http"

	berr "github.com/andylaijianbo/bastionsql/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/internal/observability"
	"github.com/andylaijianbo/bastionsql/internal/surface/httpx"
)

// JSON-RPC error codes used by MapError. /mcp and /mcp-author share this one
// table, keyed by BastionError code:
//
//	BASTION_UNAUTHENTICATED, BASTION_OBO_REQUIRED   HTTP 401  -32001
//	BASTION_FORBIDDEN, BASTION_FIELD_DENIED         HTTP 403  -32001
//	BASTION_NOT_FOUND                               HTTP 404  -32002
//	BASTION_VALIDATION_FAILED, BASTION_SQL_REJECTED,
//	BASTION_ACCEPTANCE_FAILED                       HTTP 400  -32602
//	any other 5xx                                   HTTP 5xx  -32603
//	every other BastionError code                   its HTTP status  -32000
//
// Unauthenticated and Forbidden deliberately share -32001, the code /mcp
// already used for both. Clients tell them apart by the HTTP status (401 or
// 403) and by error.data.code.
const (
	RPCCodeServerError   = -32000
	RPCCodeAccessDenied  = -32001
	RPCCodeNotFound      = -32002
	RPCCodeInvalidParams = -32602
	RPCCodeInternalError = -32603
)

// ErrorData is the JSON-RPC error.data payload of an MCP failure. Code repeats
// the BastionError code, which is how a client distinguishes a 401
// BASTION_UNAUTHENTICATED from a 403 BASTION_FORBIDDEN (both are -32001).
type ErrorData struct {
	Code            string         `json:"code"`
	Retryable       bool           `json:"retryable"`
	Action          string         `json:"action,omitempty"`
	RemediationHint string         `json:"remediationHint,omitempty"`
	TraceID         string         `json:"traceId,omitempty"`
	Details         map[string]any `json:"details,omitempty"`
}

// RPCError is the JSON-RPC 2.0 error object produced by MapError.
type RPCError struct {
	Code    int        `json:"code"`
	Message string     `json:"message"`
	Data    *ErrorData `json:"data,omitempty"`
}

// MapError converts err into the HTTP status and JSON-RPC error object that an
// MCP endpoint reports for it. It is the only place that decides either value.
//
// The status comes from the structured error (BastionError.HTTPStatus, falling
// back to berr.StatusFor on the code), so an authentication or authorization
// failure keeps its 401/403 and a store failure is a 500. An error that is not
// a BastionError is a 500.
//
// A 500 is an unclassified internal failure whose message routinely embeds
// driver or store text (engine.AuthenticateConsumer does this), so the caller
// only receives a generic message with no details. The cause stays in the
// server log written by WriteFailure.
func MapError(err error) (int, *RPCError) {
	be, ok := berr.AsBastionError(err)
	if !ok {
		return http.StatusInternalServerError, internalError(nil)
	}
	status := be.HTTPStatus
	if status == 0 {
		status = berr.StatusFor(be.Code)
	}
	if status == http.StatusInternalServerError {
		return status, internalError(be)
	}
	return status, &RPCError{
		Code:    rpcCodeFor(be.Code, status),
		Message: be.Error(),
		Data: &ErrorData{
			Code:            be.Code,
			Retryable:       be.Retryable,
			Action:          be.Action,
			RemediationHint: be.RemediationHint,
			TraceID:         be.TraceID,
			Details:         be.Details,
		},
	}
}

// internalError is the client-safe body of a 500. be may be nil.
func internalError(be *berr.BastionError) *RPCError {
	data := &ErrorData{Code: berr.CodeExecutionFailed}
	if be != nil {
		data.Retryable, data.TraceID = be.Retryable, be.TraceID
	}
	return &RPCError{Code: RPCCodeInternalError, Message: berr.CodeExecutionFailed + ": Internal server error", Data: data}
}

func rpcCodeFor(code string, status int) int {
	switch code {
	case berr.CodeUnauthenticated, berr.CodeOBORequired, berr.CodeForbidden, berr.CodeFieldDenied:
		return RPCCodeAccessDenied
	case berr.CodeNotFound:
		return RPCCodeNotFound
	case berr.CodeValidationFailed, berr.CodeSQLRejected, berr.CodeAcceptanceFailed:
		return RPCCodeInvalidParams
	}
	if status >= http.StatusInternalServerError {
		return RPCCodeInternalError
	}
	return RPCCodeServerError
}

// FailureResponse converts err into a JSON-RPC error response for req using
// MapError. It is the in-body counterpart of WriteFailure for requests that
// already returned HTTP 200: a 5xx is logged with the error and its wrapped
// cause, which never reach the client, and the context's trace ID is attached
// as error.data.traceId when the error does not carry one.
func FailureResponse(ctx context.Context, req Request, err error) *Response {
	status, rpcErr := MapError(err)
	traceID := observability.FromContext(ctx).TraceID
	if rpcErr.Data.TraceID == "" {
		rpcErr.Data.TraceID = traceID
	}
	if status >= http.StatusInternalServerError {
		logServerError(traceID, status, err, "rpc_method", req.Method)
	}
	return &Response{JSONRPC: "2.0", ID: req.ID, Error: rpcErr}
}

// logServerError records a 5xx-class failure, with its wrapped cause, in the
// server log. Only the trace ID is shared with the client-facing error; the
// message and cause stay in the log.
func logServerError(traceID string, status int, err error, attrs ...any) {
	entry := append([]any{"trace_id", traceID, "status", status}, attrs...)
	if be, ok := berr.AsBastionError(err); ok {
		entry = append(entry, "code", be.Code, "message", be.Message)
		if be.Cause != nil {
			entry = append(entry, "cause", be.Cause)
		}
	} else {
		entry = append(entry, "error", err)
	}
	slog.Error("server error response", entry...)
}

// WriteFailure writes err as an MCP failure: the HTTP status and JSON-RPC error
// object from MapError, with a null JSON-RPC id because it is called before the
// request body has been read. The trace ID is returned in the
// X-Bastion-Trace-Id header and error.data.traceId. A 5xx is also logged with
// the error and its wrapped cause, which never reach the client.
func WriteFailure(w http.ResponseWriter, r *http.Request, err error) {
	status, rpcErr := MapError(err)
	var traceID string
	if r != nil {
		traceID = observability.FromContext(r.Context()).TraceID
	}
	if traceID != "" {
		w.Header().Set("X-Bastion-Trace-Id", traceID)
		if rpcErr.Data.TraceID == "" {
			rpcErr.Data.TraceID = traceID
		}
	}
	if status >= http.StatusInternalServerError {
		var attrs []any
		if r != nil {
			attrs = []any{"method", r.Method, "path", r.URL.Path}
		}
		logServerError(traceID, status, err, attrs...)
	}
	httpx.WriteJSON(w, status, &Response{JSONRPC: "2.0", Error: rpcErr})
}
