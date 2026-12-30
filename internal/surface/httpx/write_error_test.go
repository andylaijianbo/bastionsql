package httpx

import (
	"bytes"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

func TestWriteErrorLogsServerErrorsWithCause(t *testing.T) {
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	req := httptest.NewRequest(http.MethodGet, "/api/v1/datasources/x/test", nil)
	rec := httptest.NewRecorder()
	WriteError(rec, req, berr.New(berr.CodeExecutionFailed, "Datasource check failed").WithCause(errors.New("dial tcp: refused")))
	if rec.Code < 500 {
		t.Fatalf("status = %d, want 5xx", rec.Code)
	}
	logged := buf.String()
	if !strings.Contains(logged, "server error response") || !strings.Contains(logged, "dial tcp: refused") {
		t.Fatalf("5xx structured error not logged with cause: %s", logged)
	}
	if strings.Contains(rec.Body.String(), "dial tcp") {
		t.Fatalf("cause leaked into the response body: %s", rec.Body.String())
	}

	buf.Reset()
	WriteError(httptest.NewRecorder(), req, berr.New(berr.CodeValidationFailed, "bad input"))
	if buf.Len() != 0 {
		t.Fatalf("client errors must not be logged as server errors: %s", buf.String())
	}
}
