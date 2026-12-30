package mcptransport

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestWantsProgress(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		want       bool
	}{
		{"string token", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"_meta":{"progressToken":"t"},"name":"x"}}`, true},
		{"number token", `{"jsonrpc":"2.0","id":"a","method":"tools/call","params":{"_meta":{"progressToken":0}}}`, true},
		{"no meta", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"x"}}`, false},
		{"null token", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"_meta":{"progressToken":null}}}`, false},
		{"notification", `{"jsonrpc":"2.0","method":"notifications/initialized","params":{"_meta":{"progressToken":"t"}}}`, false},
		{"batch", `[{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"_meta":{"progressToken":"t"}}}]`, false},
		{"invalid", `{`, false},
	} {
		r := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(tc.body))
		if got := wantsProgress(r); got != tc.want {
			t.Errorf("%s: wantsProgress = %v, want %v", tc.name, got, tc.want)
		}
		if b, _ := io.ReadAll(r.Body); string(b) != tc.body {
			t.Errorf("%s: body not restored: %q", tc.name, b)
		}
	}
}

func TestNewHTTPHandlerKeepsBodyLimit(t *testing.T) {
	srv := NewServer("t", "1", "", Features{})
	h := NewHTTPHandler(func(*http.Request) *mcp.Server { return srv }, nil)
	body := append([]byte(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"progressToken":"t"},"pad":"`), bytes.Repeat([]byte("a"), int(MaxRPCBodyBytes))...)
	body = append(body, `"}}`...)
	req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized body status = %d, want 413", rec.Code)
	}
}

func TestProgressWithoutReporterIsNoop(t *testing.T) {
	Progress(context.Background(), 1, 2, "x") // must not panic
	if ctx := withProgress(context.Background(), &mcp.CallToolRequest{Params: &mcp.CallToolParamsRaw{Name: "x"}}); ctx.Value(progressCtxKey{}) != nil {
		t.Fatal("no progress token must attach no reporter")
	}
}
