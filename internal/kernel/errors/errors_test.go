package errors

import (
	"fmt"
	"net/http"
	"testing"
)

func TestErrorsAndStatusMapping(t *testing.T) {
	cases := []struct {
		code string
		want int
	}{
		{CodeUnauthenticated, http.StatusUnauthorized},
		{CodeOBORequired, http.StatusUnauthorized},
		{CodeForbidden, http.StatusForbidden},
		{CodeFieldDenied, http.StatusForbidden},
		{CodeNotFound, http.StatusNotFound},
		{CodeLockHeld, http.StatusConflict},
		{CodeApprovalStale, http.StatusConflict},
		{CodeCompatibilityBlocked, http.StatusConflict},
		{CodeIdempotencyInProgress, http.StatusConflict},
		{CodeIdempotencyUncertain, http.StatusConflict},
		{CodeRateLimited, http.StatusTooManyRequests},
		{CodeLoopDetected, http.StatusTooManyRequests},
		{CodeTimeout, http.StatusGatewayTimeout},
		{CodeDatasourceUnavailable, http.StatusServiceUnavailable},
		{CodeWriteApprovalRequired, http.StatusAccepted},
		{CodeValidationFailed, http.StatusBadRequest},
		{CodeSQLRejected, http.StatusBadRequest},
		{CodeAcceptanceFailed, http.StatusBadRequest},
		{"UNKNOWN_CODE", http.StatusInternalServerError},
	}
	for _, tc := range cases {
		if got := StatusFor(tc.code); got != tc.want {
			t.Fatalf("StatusFor(%q) = %d, want %d", tc.code, got, tc.want)
		}
	}

	root := fmt.Errorf("root cause")
	be := New(CodeRateLimited, "slow down", map[string]any{"retry": true, "limit": 60}).
		WithCause(root).
		WithRemediation("backoff", "Wait 60s", true)
	if be.HTTPStatus != http.StatusTooManyRequests || !be.Retryable || be.Action != "backoff" {
		t.Fatalf("unexpected BastionError fields: %+v", be)
	}
	if be.Unwrap() != root {
		t.Fatalf("Unwrap() did not return root cause")
	}

	wrapped := fmt.Errorf("wrap: %w", be)
	got, ok := AsBastionError(wrapped)
	if !ok || got != be {
		t.Fatalf("AsBastionError failed: ok=%v got=%v", ok, got)
	}
	if _, ok := AsBastionError(root); ok {
		t.Fatalf("AsBastionError unexpectedly matched plain error")
	}
}
