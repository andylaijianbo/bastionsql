package mcpstdio

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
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

// pipeBridge runs b with stdin and stdout as pipes so a test can interleave
// writes and reads. Close stdin to stop it; the returned channel yields Run's
// error.
func pipeBridge(t *testing.T, b *Bridge) (stdin io.WriteCloser, stdout *bufio.Reader, done <-chan error) {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	ch := make(chan error, 1)
	go func() {
		ch <- b.Run(context.Background(), inR, outW)
		_ = outW.Close()
	}()
	t.Cleanup(func() { _ = inW.Close(); _ = outR.Close() })
	return inW, bufio.NewReader(outR), ch
}

func readLine(t *testing.T, r *bufio.Reader) string {
	t.Helper()
	type res struct {
		line string
		err  error
	}
	ch := make(chan res, 1)
	go func() { l, err := r.ReadString('\n'); ch <- res{l, err} }()
	select {
	case got := <-ch:
		if got.err != nil {
			t.Fatalf("read stdout: %v (partial %q)", got.err, got.line)
		}
		return strings.TrimRight(got.line, "\n")
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for a stdout line")
		return ""
	}
}

func waitDone(t *testing.T, done <-chan error) {
	t.Helper()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after stdin EOF")
	}
}

func TestBridgeStreamsProgressBeforeFinalResponse(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		// CRLF framing, a comment, an event field and data split over two lines.
		_, _ = io.WriteString(w, ": keepalive\r\nevent: message\r\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\r\ndata: \"params\":{\"progressToken\":\"p\",\"progress\":1,\"total\":2}}\r\n\r\n")
		w.(http.Flusher).Flush()
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		_, _ = io.WriteString(w, "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":5,\"result\":{}}\n\n")
	}))
	t.Cleanup(srv.Close)
	stdin, stdout, done := pipeBridge(t, New(Options{Endpoint: srv.URL}))
	_, _ = io.WriteString(stdin, `{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"_meta":{"progressToken":"p"}}}`+"\n")

	first := readLine(t, stdout)
	if !strings.Contains(first, `"notifications/progress"`) || !json.Valid([]byte(first)) {
		t.Fatalf("want the progress notification first, got %q", first)
	}
	close(release)
	var res struct {
		ID     json.RawMessage `json:"id"`
		Result json.RawMessage `json:"result"`
	}
	final := readLine(t, stdout)
	if json.Unmarshal([]byte(final), &res) != nil || string(res.ID) != "5" || res.Result == nil {
		t.Fatalf("want the final response for id 5, got %q", final)
	}
	_ = stdin.Close()
	waitDone(t, done)
}

func TestBridgeStreamWithoutResponseFails(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{}}") // no trailing blank line
	}))
	t.Cleanup(srv.Close)
	lines := runBridge(t, New(Options{Endpoint: srv.URL}), `{"jsonrpc":"2.0","id":3,"method":"tools/call"}`+"\n")
	if len(lines) != 2 || !strings.Contains(lines[0], "notifications/progress") || !strings.Contains(lines[1], `"id":3`) || !strings.Contains(lines[1], "-32603") {
		t.Fatalf("want the pending event flushed at EOF, then an error for id 3, got %q", lines)
	}
}

// cancelServer answers ping immediately and blocks tools/call until its HTTP
// request is cancelled, reporting that on cancelled.
func cancelServer(t *testing.T) (srv *httptest.Server, cancelled <-chan struct{}, requests *atomic.Int32) {
	t.Helper()
	ch := make(chan struct{}, 4)
	var n atomic.Int32
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n.Add(1)
		var e envelope
		_ = json.NewDecoder(r.Body).Decode(&e)
		if e.Method == "tools/call" {
			w.Header().Set("Content-Type", "text/event-stream")
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			ch <- struct{}{}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":`+string(e.ID)+`,"result":{}}`)
	}))
	t.Cleanup(srv.Close)
	return srv, ch, &n
}

func TestBridgeClientCancellationCancelsHTTPRequest(t *testing.T) {
	srv, cancelled, requests := cancelServer(t)
	b := New(Options{Endpoint: srv.URL})
	stdin, stdout, done := pipeBridge(t, b)
	_, _ = io.WriteString(stdin, `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"slow"}}`+"\n")
	// Make sure the call reached the server before cancelling it.
	for requests.Load() < 1 {
		time.Sleep(time.Millisecond)
	}
	_, _ = io.WriteString(stdin, `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":7,"reason":"user"}}`+"\n")
	select {
	case <-cancelled:
	case <-time.After(2 * time.Second):
		t.Fatal("server did not observe the cancellation")
	}
	// A later request still works, and is the only output.
	_, _ = io.WriteString(stdin, `{"jsonrpc":"2.0","id":8,"method":"ping"}`+"\n")
	if line := readLine(t, stdout); !strings.Contains(line, `"id":8`) {
		t.Fatalf("want the ping response, got %q", line)
	}
	_ = stdin.Close()
	waitDone(t, done)
	if rest, _ := io.ReadAll(stdout); len(rest) != 0 {
		t.Fatalf("want no output for the cancelled call, got %q", rest)
	}
	if n := requests.Load(); n != 2 {
		t.Fatalf("want 2 POSTs (call and ping, no forwarded cancellation), got %d", n)
	}
	b.callsMu.Lock()
	defer b.callsMu.Unlock()
	if len(b.calls) != 0 {
		t.Fatalf("in-flight map not empty: %v", b.calls)
	}
}

func TestBridgeIgnoresUnknownOrMalformedCancellation(t *testing.T) {
	srv, _, requests := cancelServer(t)
	lines := runBridge(t, New(Options{Endpoint: srv.URL}), strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"ping"}`,
		`{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":99}}`,
		`{"jsonrpc":"2.0","method":"notifications/cancelled","params":"bogus"}`,
		`{"jsonrpc":"2.0","method":"notifications/cancelled"}`,
	}, "\n")+"\n")
	if len(lines) != 1 || !strings.Contains(lines[0], `"id":1`) {
		t.Fatalf("want only the ping response, got %q", lines)
	}
	if n := requests.Load(); n != 1 {
		t.Fatalf("cancellations must not be forwarded: server saw %d requests", n)
	}
}

func TestReadSSE(t *testing.T) {
	var got []string
	err := readSSE(strings.NewReader(": c\nid: 1\ndata:a\ndata: b\nretry: 5\n\n\n\ndata: {\"x\":1}\r\n\r\ndata:  two spaces\n"), func(m []byte) bool { got = append(got, string(m)); return true })
	want := []string{"a\nb", `{"x":1}`, " two spaces"}
	if err != nil || strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("got %q, %v; want %q", got, err, want)
	}
}
