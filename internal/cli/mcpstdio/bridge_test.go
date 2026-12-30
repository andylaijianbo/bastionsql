package mcpstdio

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func sdkServer(t *testing.T) *httptest.Server {
	t.Helper()
	server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	h := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server },
		&mcp.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return srv
}

func runBridge(t *testing.T, b *Bridge, input string) []string {
	t.Helper()
	var out bytes.Buffer
	if err := b.Run(context.Background(), strings.NewReader(input), &out); err != nil {
		t.Fatalf("Run: %v", err)
	}
	return strings.Split(strings.TrimRight(out.String(), "\n"), "\n")
}

func batchIDs(t *testing.T, line string) []string {
	t.Helper()
	var items []struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Result  json.RawMessage `json:"result"`
		Error   json.RawMessage `json:"error"`
	}
	if err := json.Unmarshal([]byte(line), &items); err != nil {
		t.Fatalf("want one JSON array line, got %q: %v", line, err)
	}
	ids := make([]string, 0, len(items))
	for _, it := range items {
		if it.JSONRPC != "2.0" {
			t.Fatalf("item without jsonrpc 2.0: %q", line)
		}
		ids = append(ids, string(it.ID))
	}
	return ids
}

func TestBridgeForwardsBatchAsOneArrayLine(t *testing.T) {
	srv := sdkServer(t)
	b := New(Options{Endpoint: srv.URL})
	lines := runBridge(t, b, `[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","id":"two","method":"tools/list"}]`+"\n")
	if len(lines) != 1 {
		t.Fatalf("want 1 line, got %d: %q", len(lines), lines)
	}
	ids := batchIDs(t, lines[0])
	got := map[string]bool{}
	for _, id := range ids {
		got[id] = true
	}
	if len(ids) != 2 || !got["1"] || !got[`"two"`] {
		t.Fatalf("want ids 1 and \"two\", got %v in %s", ids, lines[0])
	}
}

func TestBridgeBatchTransportErrorYieldsErrorArray(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "JSON-RPC batching is not supported", http.StatusBadRequest)
	}))
	t.Cleanup(srv.Close)
	b := New(Options{Endpoint: srv.URL})
	lines := runBridge(t, b, `[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","method":"notifications/initialized"},{"jsonrpc":"2.0","id":2,"method":"ping"}]`+"\n")
	if len(lines) != 1 {
		t.Fatalf("want 1 line, got %q", lines)
	}
	if ids := batchIDs(t, lines[0]); len(ids) != 2 || ids[0] != "1" || ids[1] != "2" {
		t.Fatalf("want error ids [1 2], got %v in %s", ids, lines[0])
	}
	if !strings.Contains(lines[0], `"code":-32603`) {
		t.Fatalf("want JSON-RPC internal errors, got %s", lines[0])
	}
}

func TestBridgeBatchAuthErrorWithNullIDIsExpandedPerRequest(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"unauthorized"}}`)
	}))
	t.Cleanup(srv.Close)
	lines := runBridge(t, New(Options{Endpoint: srv.URL}), `[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","id":2,"method":"ping"}]`+"\n")
	if ids := batchIDs(t, lines[0]); len(ids) != 2 || ids[0] != "1" || ids[1] != "2" {
		t.Fatalf("want ids [1 2], got %v in %s", ids, lines[0])
	}
	if !strings.Contains(lines[0], "unauthorized") {
		t.Fatalf("want server error preserved, got %s", lines[0])
	}
}

func TestBridgeSingleRequestStillOneObjectLine(t *testing.T) {
	srv := sdkServer(t)
	lines := runBridge(t, New(Options{Endpoint: srv.URL}), `{"jsonrpc":"2.0","id":7,"method":"ping"}`+"\n")
	var res struct {
		ID json.RawMessage `json:"id"`
	}
	if len(lines) != 1 || json.Unmarshal([]byte(lines[0]), &res) != nil || string(res.ID) != "7" {
		t.Fatalf("want one object line with id 7, got %q", lines)
	}
}

func TestBridgeExitsOnStdinEOFWhileRequestHangs(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	t.Cleanup(func() { close(release); srv.Close() })
	b := New(Options{Endpoint: srv.URL, ShutdownGrace: 100 * time.Millisecond})
	done := make(chan error, 1)
	var out bytes.Buffer
	go func() {
		done <- b.Run(context.Background(), strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/call"}`+"\n"), &out)
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after stdin EOF while a request was in flight")
	}
}

func TestBridgeFinishesFastRequestsAfterStdinEOF(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(50 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{}}`)
	}))
	t.Cleanup(srv.Close)
	lines := runBridge(t, New(Options{Endpoint: srv.URL, ShutdownGrace: 2 * time.Second}), `{"jsonrpc":"2.0","id":1,"method":"ping"}`+"\n")
	if len(lines) != 1 || !strings.Contains(lines[0], `"result"`) {
		t.Fatalf("want the in-flight response written before exit, got %q", lines)
	}
}

// lockedWriter fails the test if two Write calls overlap.
type lockedWriter struct {
	t    *testing.T
	busy sync.Mutex
	buf  bytes.Buffer
}

func (w *lockedWriter) Write(p []byte) (int, error) {
	if !w.busy.TryLock() {
		w.t.Error("concurrent writes to stdout")
		return len(p), nil
	}
	defer w.busy.Unlock()
	time.Sleep(time.Millisecond)
	return w.buf.Write(p)
}

func TestBridgeConcurrentResponsesNeverInterleave(t *testing.T) {
	srv := sdkServer(t)
	var in strings.Builder
	for i := 1; i <= 40; i++ {
		in.WriteString(`{"jsonrpc":"2.0","id":` + strconv.Itoa(i) + `,"method":"ping"}` + "\n")
	}
	w := &lockedWriter{t: t}
	if err := New(Options{Endpoint: srv.URL}).Run(context.Background(), strings.NewReader(in.String()), w); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimRight(w.buf.String(), "\n"), "\n")
	if len(lines) != 40 {
		t.Fatalf("want 40 lines, got %d", len(lines))
	}
	for _, l := range lines {
		if !json.Valid([]byte(l)) {
			t.Fatalf("corrupt line %q", l)
		}
	}
}
