package mcptransport_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcptransport"
)

func TestMapErrorStatusAndJSONRPCCode(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   int
		wantData   string
		wantMsg    string
	}{
		{
			name:       "unauthenticated",
			err:        berr.New(berr.CodeUnauthenticated, "Missing consumer credential"),
			wantStatus: http.StatusUnauthorized, wantCode: -32001, wantData: berr.CodeUnauthenticated,
			wantMsg: "BASTION_UNAUTHENTICATED: Missing consumer credential",
		},
		{
			name:       "OBO required",
			err:        berr.New(berr.CodeOBORequired, "Delegated user token is required"),
			wantStatus: http.StatusUnauthorized, wantCode: -32001, wantData: berr.CodeOBORequired,
		},
		{
			name:       "forbidden",
			err:        berr.New(berr.CodeForbidden, "Client IP is not in consumer allowed CIDRs"),
			wantStatus: http.StatusForbidden, wantCode: -32001, wantData: berr.CodeForbidden,
		},
		{
			name:       "field denied",
			err:        berr.New(berr.CodeFieldDenied, "Field is denied"),
			wantStatus: http.StatusForbidden, wantCode: -32001, wantData: berr.CodeFieldDenied,
		},
		{
			name:       "not found",
			err:        berr.New(berr.CodeNotFound, "No such resource"),
			wantStatus: http.StatusNotFound, wantCode: -32002, wantData: berr.CodeNotFound,
		},
		{
			name:       "validation failed",
			err:        berr.New(berr.CodeValidationFailed, "candidateId is required"),
			wantStatus: http.StatusBadRequest, wantCode: -32602, wantData: berr.CodeValidationFailed,
		},
		{
			name:       "unchanged non-auth codes keep their own mapping",
			err:        berr.New(berr.CodeRateLimited, "Slow down"),
			wantStatus: http.StatusTooManyRequests, wantCode: -32000, wantData: berr.CodeRateLimited,
			wantMsg: "BASTION_RATE_LIMITED: Slow down",
		},
		{
			name:       "execution failed is a 500 with a generic message",
			err:        berr.New(berr.CodeExecutionFailed, "Authenticate consumer: sql: database is closed"),
			wantStatus: http.StatusInternalServerError, wantCode: -32603, wantData: berr.CodeExecutionFailed,
			wantMsg: "BASTION_EXECUTION_FAILED: Internal server error",
		},
		{
			name:       "plain error is a 500 with a generic message",
			err:        errors.New("dial tcp 10.0.0.7:5432: connectex: connection refused"),
			wantStatus: http.StatusInternalServerError, wantCode: -32603, wantData: berr.CodeExecutionFailed,
			wantMsg: "BASTION_EXECUTION_FAILED: Internal server error",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, rpcErr := mcptransport.MapError(tc.err)
			if status != tc.wantStatus {
				t.Fatalf("status = %d, want %d", status, tc.wantStatus)
			}
			if rpcErr.Code != tc.wantCode {
				t.Fatalf("JSON-RPC code = %d, want %d", rpcErr.Code, tc.wantCode)
			}
			if rpcErr.Data == nil || rpcErr.Data.Code != tc.wantData {
				t.Fatalf("error.data.code = %+v, want %s", rpcErr.Data, tc.wantData)
			}
			if tc.wantMsg != "" && rpcErr.Message != tc.wantMsg {
				t.Fatalf("message = %q, want %q", rpcErr.Message, tc.wantMsg)
			}
		})
	}
}

func TestWriteFailureWritesJSONRPCError(t *testing.T) {
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	mcptransport.WriteFailure(rec, req, berr.New(berr.CodeUnauthenticated, "Missing consumer credential"))

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
	var got struct {
		JSONRPC string `json:"jsonrpc"`
		ID      any    `json:"id"`
		Error   *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
			Data    struct {
				Code    string `json:"code"`
				TraceID string `json:"traceId"`
			} `json:"data"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode response %q: %v", rec.Body.String(), err)
	}
	if got.JSONRPC != "2.0" || got.ID != nil || got.Error == nil {
		t.Fatalf("unexpected envelope: %s", rec.Body.String())
	}
	if got.Error.Code != -32001 || got.Error.Data.Code != berr.CodeUnauthenticated || got.Error.Data.TraceID == "" {
		t.Fatalf("unexpected error object: %s", rec.Body.String())
	}
	if rec.Header().Get("X-Bastion-Trace-Id") != got.Error.Data.TraceID {
		t.Fatalf("trace header %q does not match error.data.traceId %q", rec.Header().Get("X-Bastion-Trace-Id"), got.Error.Data.TraceID)
	}
}

func TestWriteFailureLogsAndHidesInternalDetails(t *testing.T) {
	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	secret := "password authentication failed for user bastionsql"
	err := berr.New(berr.CodeExecutionFailed, "Authenticate consumer: "+secret).WithCause(fmt.Errorf("store: %s", secret))
	rec := httptest.NewRecorder()
	mcptransport.WriteFailure(rec, httptest.NewRequest(http.MethodPost, "/mcp", nil), err)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", rec.Code)
	}
	if body := rec.Body.String(); strings.Contains(body, "password") || strings.Contains(body, "bastionsql") {
		t.Fatalf("500 body leaked internal details: %s", body)
	}
	if !strings.Contains(rec.Body.String(), "Internal server error") {
		t.Fatalf("500 body is missing the generic message: %s", rec.Body.String())
	}
	if !strings.Contains(logs.String(), "server error response") || !strings.Contains(logs.String(), "password authentication failed") {
		t.Fatalf("server log should carry the cause, got: %s", logs.String())
	}
}
