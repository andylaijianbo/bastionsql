package errors

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
)

// Canonical BastionSQL error codes (Spec Rev 1.2).
const (
	CodeUnauthenticated       = "BASTION_UNAUTHENTICATED"
	CodeForbidden             = "BASTION_FORBIDDEN"
	CodeNotFound              = "BASTION_NOT_FOUND"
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

// BastionError is a structured platform error carrying an HTTP status, stable code,
// and agent-actionable remediation hints.
type BastionError struct {
	Code            string         `json:"code"`
	Message         string         `json:"message"`
	HTTPStatus      int            `json:"-"`
	Retryable       bool           `json:"retryable"`
	Action          string         `json:"action,omitempty"`
	RemediationHint string         `json:"remediationHint,omitempty"`
	TraceID         string         `json:"traceId,omitempty"`
	Details         map[string]any `json:"details,omitempty"`
}

func (e *BastionError) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

// New constructs a structured BastionError with HTTP status derived from code.
func New(code, message string, details ...map[string]any) *BastionError {
	var det map[string]any
	if len(details) > 0 && details[0] != nil {
		det = details[0]
	}
	retryable := false
	if det != nil {
		if r, ok := det["retry"].(bool); ok {
			retryable = r
		}
	}
	return &BastionError{
		Code:       code,
		Message:    message,
		HTTPStatus: StatusFor(code),
		Retryable:  retryable,
		TraceID:    newTraceID(),
		Details:    det,
	}
}

// WithRemediation attaches machine-actionable remediation guidance.
func (e *BastionError) WithRemediation(action, hint string, retryable bool) *BastionError {
	e.Action = action
	e.RemediationHint = hint
	e.Retryable = retryable
	return e
}

// AsBastionError unwraps err into *BastionError if present.
func AsBastionError(err error) (*BastionError, bool) {
	var be *BastionError
	if errors.As(err, &be) && be != nil {
		return be, true
	}
	return nil, false
}

// StatusFor maps a canonical BASTION_* code to its HTTP status code.
func StatusFor(code string) int {
	switch code {
	case CodeUnauthenticated, CodeOBORequired:
		return http.StatusUnauthorized
	case CodeForbidden, CodeFieldDenied:
		return http.StatusForbidden
	case CodeNotFound:
		return http.StatusNotFound
	case CodeLockHeld, CodeApprovalStale, CodeCompatibilityBlocked, CodeIdempotencyInProgress, CodeIdempotencyUncertain:
		return http.StatusConflict
	case CodeRateLimited, CodeLoopDetected:
		return http.StatusTooManyRequests
	case CodeTimeout:
		return http.StatusGatewayTimeout
	case CodeDatasourceUnavailable:
		return http.StatusServiceUnavailable
	case CodeWriteApprovalRequired:
		return http.StatusAccepted
	case CodeValidationFailed, CodeSQLRejected, CodeAcceptanceFailed:
		return http.StatusBadRequest
	case CodeExecutionFailed:
		return http.StatusInternalServerError
	default:
		return http.StatusInternalServerError
	}
}

func newTraceID() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}
