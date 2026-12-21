package errors

import (
	"errors"
	"fmt"
	"maps"
	"net/http"
)

const (
	CodeUnauthenticated       = "BASTION_UNAUTHENTICATED"
	CodeForbidden             = "BASTION_FORBIDDEN"
	CodeNotFound              = "BASTION_NOT_FOUND"
	CodeMethodNotAllowed      = "BASTION_METHOD_NOT_ALLOWED"
	CodeValidationFailed      = "BASTION_VALIDATION_FAILED"
	CodeSQLRejected           = "BASTION_SQL_REJECTED"
	CodeTimeout               = "BASTION_TIMEOUT"
	CodeRateLimited           = "BASTION_RATE_LIMITED"
	CodeLockHeld              = "BASTION_LOCK_HELD"
	CodeFieldDenied           = "BASTION_FIELD_DENIED"
	CodeOBORequired           = "BASTION_OBO_REQUIRED"
	CodeApprovalStale         = "BASTION_APPROVAL_STALE"
	CodeCompatibilityBlocked  = "BASTION_COMPATIBILITY_BLOCKED"
	CodeAcceptanceFailed      = "BASTION_ACCEPTANCE_FAILED"
	CodeLoopDetected          = "BASTION_LOOP_DETECTED"
	CodeWriteApprovalRequired = "BASTION_WRITE_APPROVAL_REQUIRED"
	CodeIdempotencyInProgress = "BASTION_IDEMPOTENCY_IN_PROGRESS"
	CodeIdempotencyUncertain  = "BASTION_IDEMPOTENCY_UNCERTAIN"
	CodeExecutionFailed       = "BASTION_EXECUTION_FAILED"
	CodeDatasourceUnavailable = "BASTION_DATASOURCE_UNAVAILABLE"
)

var codeHTTPStatus = map[string]int{
	CodeUnauthenticated:       http.StatusUnauthorized,
	CodeOBORequired:           http.StatusUnauthorized,
	CodeForbidden:             http.StatusForbidden,
	CodeFieldDenied:           http.StatusForbidden,
	CodeNotFound:              http.StatusNotFound,
	CodeMethodNotAllowed:      http.StatusMethodNotAllowed,
	CodeLockHeld:              http.StatusConflict,
	CodeApprovalStale:         http.StatusConflict,
	CodeCompatibilityBlocked:  http.StatusConflict,
	CodeIdempotencyInProgress: http.StatusConflict,
	CodeIdempotencyUncertain:  http.StatusConflict,
	CodeRateLimited:           http.StatusTooManyRequests,
	CodeLoopDetected:          http.StatusTooManyRequests,
	CodeTimeout:               http.StatusGatewayTimeout,
	CodeDatasourceUnavailable: http.StatusServiceUnavailable,
	CodeWriteApprovalRequired: http.StatusAccepted,
	CodeValidationFailed:      http.StatusBadRequest,
	CodeSQLRejected:           http.StatusBadRequest,
	CodeAcceptanceFailed:      http.StatusBadRequest,
}

type BastionError struct {
	Code            string         `json:"code"`
	Message         string         `json:"message"`
	HTTPStatus      int            `json:"-"`
	Retryable       bool           `json:"retryable"`
	Action          string         `json:"action,omitempty"`
	RemediationHint string         `json:"remediationHint,omitempty"`
	TraceID         string         `json:"traceId,omitempty"`
	Details         map[string]any `json:"details,omitempty"`
	Cause           error          `json:"-"`
}

func (e *BastionError) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}
func (e *BastionError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Cause
}

func New(code, message string, details ...map[string]any) *BastionError {
	var det map[string]any
	retryable := false
	if len(details) > 0 && len(details[0]) > 0 {
		det = maps.Clone(details[0])
		retryable, _ = det["retry"].(bool)
	}
	return &BastionError{Code: code, Message: message, HTTPStatus: StatusFor(code), Retryable: retryable, Details: det}
}

// Internal builds a server-side failure with a fixed, client-safe message.
// The message is what API and MCP clients receive; cause carries the driver,
// network or store detail for operators and is never serialized into the
// response (httpx.WriteError logs the cause of 5xx responses).
func Internal(code, message string, cause error, details ...map[string]any) *BastionError {
	return New(code, message, details...).WithCause(cause)
}

func (e *BastionError) WithCause(err error) *BastionError {
	if e != nil {
		e.Cause = err
	}
	return e
}
func (e *BastionError) WithRemediation(action, hint string, retryable bool) *BastionError {
	if e != nil {
		e.Action, e.RemediationHint, e.Retryable = action, hint, retryable
	}
	return e
}

func AsBastionError(err error) (*BastionError, bool) {
	var be *BastionError
	return be, errors.As(err, &be) && be != nil
}

func StatusFor(code string) int {
	if st, ok := codeHTTPStatus[code]; ok {
		return st
	}
	return http.StatusInternalServerError
}
