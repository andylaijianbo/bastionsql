package mcpstdio

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcptransport"
)

// slotServer blocks every tools/call until its HTTP request is cancelled and
// answers anything else at once. It records which ids reached it and signals
// each cancelled call id on cancelled.
type slotServer struct {
	*httptest.Server
	mu        sync.Mutex
	seen      map[string]bool
	arrived   chan string
	cancelled chan string
}

func newSlotServer(t *testing.T) *slotServer {
	t.Helper()
	s := &slotServer{seen: map[string]bool{}, arrived: make(chan string, 1024), cancelled: make(chan string, 1024)}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var e envelope
		_ = json.NewDecoder(r.Body).Decode(&e)
		id := canonicalID(e.ID)
		s.mu.Lock()
		s.seen[id] = true
		s.mu.Unlock()
		if e.Method == "tools/call" {
			w.Header().Set("Content-Type", "text/event-stream")
			w.(http.Flusher).Flush()
			s.arrived <- id
			<-r.Context().Done()
			s.cancelled <- id
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":`+string(e.ID)+`,"result":{}}`)
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *slotServer) sawID(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.seen[id]
}

func waitFor(t *testing.T, ch <-chan string, want string, within time.Duration) {
	t.Helper()
	deadline := time.After(within)
	for {
		select {
		case got := <-ch:
			if got == want {
				return
			}
		case <-deadline:
			t.Fatalf("timed out waiting for %s", want)
		}
	}
}

func toolCall(id int) string {
	return `{"jsonrpc":"2.0","id":` + strconv.Itoa(id) + `,"method":"tools/call","params":{"name":"slow"}}` + "\n"
}

func cancelMsg(id int) string {
	return `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":` + strconv.Itoa(id) + `}}` + "\n"
}

// fillSlots starts maxInFlight hanging calls with ids 1..maxInFlight and
// waits until all of them reached the server.
func fillSlots(t *testing.T, s *slotServer, stdin io.Writer) {
	t.Helper()
	for i := 1; i <= maxInFlight; i++ {
		_, _ = io.WriteString(stdin, toolCall(i))
	}
	for i := 1; i <= maxInFlight; i++ {
		select {
		case <-s.arrived:
		case <-time.After(5 * time.Second):
			t.Fatalf("only %d of %d calls reached the server", i-1, maxInFlight)
		}
	}
}

func assertNoCalls(t *testing.T, b *Bridge) {
	t.Helper()
	b.callsMu.Lock()
	defer b.callsMu.Unlock()
	if len(b.calls) != 0 {
		t.Fatalf("in-flight map not empty: %v", b.calls)
	}
}

// With every slot taken, a queued request must not stop stdin from being
// read: a cancellation that follows it still reaches the slot holder.
func TestBridgeCancellationReadWhileAllSlotsBusy(t *testing.T) {
	s := newSlotServer(t)
	b := New(Options{Endpoint: s.URL})
	stdin, stdout, done := pipeBridge(t, b)
	fillSlots(t, s, stdin)

	_, _ = io.WriteString(stdin, `{"jsonrpc":"2.0","id":9,"method":"ping"}`+"\n")
	_, _ = io.WriteString(stdin, cancelMsg(1))
	waitFor(t, s.cancelled, "1", 2*time.Second)
	// The freed slot serves the queued ping, which is the first output.
	if line := readLine(t, stdout); !strings.Contains(line, `"id":9`) || !strings.Contains(line, `"result"`) {
		t.Fatalf("want the ping response, got %q", line)
	}
	for i := 2; i <= maxInFlight; i++ {
		_, _ = io.WriteString(stdin, cancelMsg(i))
	}
	_ = stdin.Close()
	waitDone(t, done)
	if rest, _ := io.ReadAll(stdout); len(rest) != 0 {
		t.Fatalf("cancelled calls must write nothing, got %q", rest)
	}
	assertNoCalls(t, b)
}

// A request cancelled while waiting for a slot is never sent.
func TestBridgeCancelledQueuedRequestIsNotSent(t *testing.T) {
	s := newSlotServer(t)
	b := New(Options{Endpoint: s.URL})
	stdin, stdout, done := pipeBridge(t, b)
	fillSlots(t, s, stdin)

	_, _ = io.WriteString(stdin, toolCall(100))
	_, _ = io.WriteString(stdin, cancelMsg(100))
	_, _ = io.WriteString(stdin, `{"jsonrpc":"2.0","id":200,"method":"ping"}`+"\n")
	_, _ = io.WriteString(stdin, cancelMsg(1)) // frees a slot for the queue
	waitFor(t, s.cancelled, "1", 2*time.Second)
	if line := readLine(t, stdout); !strings.Contains(line, `"id":200`) {
		t.Fatalf("want the ping response first, got %q", line)
	}
	if s.sawID("100") {
		t.Fatal("the cancelled queued request was sent to the server")
	}
	for i := 2; i <= maxInFlight; i++ {
		_, _ = io.WriteString(stdin, cancelMsg(i))
	}
	_ = stdin.Close()
	waitDone(t, done)
	if rest, _ := io.ReadAll(stdout); len(rest) != 0 {
		t.Fatalf("want no output for cancelled calls, got %q", rest)
	}
	assertNoCalls(t, b)
}

// A burst far beyond the queue is answered in full, part of it with an
// immediate overload error, without one goroutine per request.
func TestBridgeBurstIsBoundedAndFullyAnswered(t *testing.T) {
	const burst = 500
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var e envelope
		_ = json.NewDecoder(r.Body).Decode(&e)
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":`+string(e.ID)+`,"result":{}}`)
	}))
	t.Cleanup(srv.Close)
	before := runtime.NumGoroutine()
	stdin, stdout, done := pipeBridge(t, New(Options{Endpoint: srv.URL}))
	go func() {
		for i := 1; i <= burst; i++ {
			_, _ = io.WriteString(stdin, `{"jsonrpc":"2.0","id":`+strconv.Itoa(i)+`,"method":"ping"}`+"\n")
		}
	}()

	seen := map[string]int{}
	record := func(line string) (overloaded bool) {
		var res struct {
			ID     json.RawMessage `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := json.Unmarshal([]byte(line), &res); err != nil {
			t.Fatalf("invalid line %q: %v", line, err)
		}
		seen[string(res.ID)]++
		return res.Error != nil && strings.Contains(res.Error.Message, "overloaded")
	}
	// While the server holds every request, all overflow is rejected at once.
	rejected := burst - maxInFlight - maxPending
	for range rejected {
		if line := readLine(t, stdout); !record(line) {
			t.Fatalf("want an overload error while the server is blocked, got %q", line)
		}
	}
	if n := runtime.NumGoroutine() - before; n > 100 {
		t.Fatalf("goroutines grew by %d for a burst of %d", n, burst)
	}
	close(release)
	for range burst - rejected {
		if line := readLine(t, stdout); record(line) {
			t.Fatalf("queued request rejected: %q", line)
		}
	}
	_ = stdin.Close()
	waitDone(t, done)
	for i := 1; i <= burst; i++ {
		if n := seen[strconv.Itoa(i)]; n != 1 {
			t.Fatalf("id %d answered %d times", i, n)
		}
	}
}

// headerRecorder serves the real BastionSQL MCP handler and records the
// MCP-Protocol-Version header of each request by method.
type headerRecorder struct {
	mu      sync.Mutex
	version map[string]string
}

func protocolServer(t *testing.T) (*httptest.Server, *headerRecorder) {
	t.Helper()
	server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	mcp.AddTool(server, &mcp.Tool{Name: "echo"}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "ok"}}}, nil, nil
	})
	h := mcptransport.NewHTTPHandler(func(*http.Request) *mcp.Server { return server }, nil)
	rec := &headerRecorder{version: map[string]string{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var e envelope
		_ = json.Unmarshal(body, &e)
		rec.mu.Lock()
		rec.version[e.Method] = r.Header.Get("MCP-Protocol-Version")
		rec.mu.Unlock()
		r.Body = io.NopCloser(strings.NewReader(string(body)))
		h.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv, rec
}

const modernMeta = `"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"c","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}`

// A 2026-07-28 client starts with server/discover and carries the protocol
// version in each request's _meta; the server rejects a request whose
// MCP-Protocol-Version header does not match it (-32020).
func TestBridgeSendsPerRequestProtocolVersion(t *testing.T) {
	srv, rec := protocolServer(t)
	lines := runBridge(t, New(Options{Endpoint: srv.URL}), strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{` + modernMeta + `}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{` + modernMeta + `}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{},` + modernMeta + `}}`,
	}, "\n")+"\n")
	if len(lines) != 3 {
		t.Fatalf("want 3 responses, got %q", lines)
	}
	for _, l := range lines {
		if strings.Contains(l, `"error"`) || !strings.Contains(l, `"result"`) {
			t.Fatalf("want every request to succeed, got %s", l)
		}
	}
	for _, m := range []string{"server/discover", "tools/list", "tools/call"} {
		if got := rec.version[m]; got != "2026-07-28" {
			t.Fatalf("%s sent MCP-Protocol-Version %q, want 2026-07-28", m, got)
		}
	}
}

// After a legacy initialize, requests without _meta keep the negotiated
// version; a later request with _meta uses its own.
func TestBridgeLegacyVersionStaysForRequestsWithoutMeta(t *testing.T) {
	srv, rec := protocolServer(t)
	lines := runBridge(t, New(Options{Endpoint: srv.URL}), strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"c","version":"1"}}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{},` + modernMeta + `}}`,
	}, "\n")+"\n")
	if len(lines) != 3 || strings.Contains(strings.Join(lines, ""), `"error"`) {
		t.Fatalf("want 3 successful responses, got %q", lines)
	}
	if rec.version["tools/list"] != "2025-06-18" || rec.version["tools/call"] != "2026-07-28" {
		t.Fatalf("want tools/list on 2025-06-18 and tools/call on 2026-07-28, got %v", rec.version)
	}
}

func sseServer(t *testing.T, contentType string, write func(w http.ResponseWriter, f http.Flusher, r *http.Request)) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", contentType)
		write(w, w.(http.Flusher), r)
	}))
	t.Cleanup(srv.Close)
	return srv
}

const finalResponse = "data: {\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{}}\n\n"

// A non-JSON event answers the request with one error and ends the stream;
// the real response that follows is not written as a second answer.
func TestBridgeNonJSONEventYieldsExactlyOneAnswer(t *testing.T) {
	srv := sseServer(t, "text/event-stream", func(w http.ResponseWriter, _ http.Flusher, _ *http.Request) {
		_, _ = io.WriteString(w, "data: not-json\n\ndata: also-bad\n\n"+finalResponse)
	})
	lines := runBridge(t, New(Options{Endpoint: srv.URL}), toolCall(3))
	if len(lines) != 1 || !strings.Contains(lines[0], `"id":3`) || !strings.Contains(lines[0], "-32603") {
		t.Fatalf("want exactly one error for id 3, got %q", lines)
	}
}

// Only the first response for the request id is written.
func TestBridgeDuplicateResponseWrittenOnce(t *testing.T) {
	srv := sseServer(t, "text/event-stream", func(w http.ResponseWriter, _ http.Flusher, _ *http.Request) {
		_, _ = io.WriteString(w, finalResponse+finalResponse)
	})
	if lines := runBridge(t, New(Options{Endpoint: srv.URL}), toolCall(3)); len(lines) != 1 {
		t.Fatalf("want one response, got %q", lines)
	}
}

// data: null, {} and non-object JSON are not JSON-RPC messages: they are
// skipped without output or error.
func TestBridgeSkipsNullAndNonMessageEvents(t *testing.T) {
	srv := sseServer(t, "text/event-stream", func(w http.ResponseWriter, _ http.Flusher, _ *http.Request) {
		_, _ = io.WriteString(w, "data: null\n\ndata: {}\n\ndata: [1]\n\ndata: 7\n\n"+finalResponse)
	})
	lines := runBridge(t, New(Options{Endpoint: srv.URL}), toolCall(3))
	if len(lines) != 1 || !strings.Contains(lines[0], `"result"`) {
		t.Fatalf("want only the final response, got %q", lines)
	}
}

// A body past MaxResponseBytes is an error naming the limit, never a
// truncated event dispatched as if it were complete.
func TestBridgeOversizedResponseIsOneError(t *testing.T) {
	const limit = 64 * 1024
	padding := strings.Repeat("x", 2*limit)
	event := "data: {\"jsonrpc\":\"2.0\",\"method\":\"m\"}\n\n"
	for name, tc := range map[string]struct{ contentType, body string }{
		"sse":  {"text/event-stream", "data: {\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{\"pad\":\"" + padding + "\"}}\n\n"},
		"json": {"application/json", `{"jsonrpc":"2.0","id":3,"result":{"pad":"` + padding + `"}}`},
		// The limit falls right after complete events and padding, which a
		// plain LimitReader reported as a clean EOF.
		"boundary": {"text/event-stream", strings.Repeat(event, limit/len(event)) + strings.Repeat(" ", limit%len(event)) + finalResponse},
	} {
		t.Run(name, func(t *testing.T) {
			srv := sseServer(t, tc.contentType, func(w http.ResponseWriter, _ http.Flusher, _ *http.Request) {
				_, _ = io.WriteString(w, tc.body)
			})
			lines := runBridge(t, New(Options{Endpoint: srv.URL, MaxResponseBytes: limit}), toolCall(3))
			last := lines[len(lines)-1]
			for _, l := range lines {
				if !json.Valid([]byte(l)) {
					t.Fatalf("partial JSON written: %.80q", l)
				}
				if strings.Contains(l, `"result"`) {
					t.Fatalf("response past the limit was written: %.80q", l)
				}
			}
			if !strings.Contains(last, `"id":3`) || !strings.Contains(last, "exceeds the size limit") {
				t.Fatalf("want a size-limit error for id 3, got %.200q", last)
			}
		})
	}
}

// Media types are case-insensitive and may carry parameters.
func TestBridgeRecognizesEventStreamWithParameters(t *testing.T) {
	release := make(chan struct{})
	srv := sseServer(t, "Text/Event-Stream; charset=utf-8", func(w http.ResponseWriter, f http.Flusher, r *http.Request) {
		_, _ = io.WriteString(w, "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{}}\n\n")
		f.Flush()
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		_, _ = io.WriteString(w, finalResponse)
	})
	stdin, stdout, done := pipeBridge(t, New(Options{Endpoint: srv.URL}))
	_, _ = io.WriteString(stdin, toolCall(3))
	if first := readLine(t, stdout); !strings.Contains(first, "notifications/progress") {
		t.Fatalf("want progress streamed first, got %q", first)
	}
	close(release)
	if final := readLine(t, stdout); !strings.Contains(final, `"id":3`) || !strings.Contains(final, `"result"`) {
		t.Fatalf("want the final response, got %q", final)
	}
	_ = stdin.Close()
	waitDone(t, done)
}

func TestIsEventStream(t *testing.T) {
	for ct, want := range map[string]bool{
		"text/event-stream":                true,
		"TEXT/EVENT-STREAM; charset=utf-8": true,
		"text/event-stream;;bad":           true,
		"application/json":                 false,
		"":                                 false,
	} {
		if got := isEventStream(ct); got != want {
			t.Errorf("isEventStream(%q) = %v, want %v", ct, got, want)
		}
	}
}

// The default client has no overall timeout, which would cut a long
// streamed tool call off mid-body; only the header wait is bounded.
func TestBridgeDefaultClientHasNoOverallTimeout(t *testing.T) {
	c := New(Options{}).opts.HTTPClient
	tr, ok := c.Transport.(*http.Transport)
	if c.Timeout != 0 || !ok || tr.ResponseHeaderTimeout < 120*time.Second {
		t.Fatalf("want no client timeout and a header timeout above the 120s call cap, got %v / %#v", c.Timeout, c.Transport)
	}
}

// A stream that keeps sending keepalives outlives the idle timeout many
// times over; one that goes silent is aborted with an error.
func TestBridgeIdleTimeout(t *testing.T) {
	const idle = 300 * time.Millisecond
	t.Run("keepalives", func(t *testing.T) {
		srv := sseServer(t, "text/event-stream", func(w http.ResponseWriter, f http.Flusher, _ *http.Request) {
			for range 30 { // 1.5s in total
				_, _ = io.WriteString(w, ": keepalive\n\n")
				f.Flush()
				time.Sleep(50 * time.Millisecond)
			}
			_, _ = io.WriteString(w, finalResponse)
		})
		lines := runBridge(t, New(Options{Endpoint: srv.URL, IdleTimeout: idle}), toolCall(3))
		if len(lines) != 1 || !strings.Contains(lines[0], `"result"`) {
			t.Fatalf("want the final response, got %q", lines)
		}
	})
	t.Run("stalled", func(t *testing.T) {
		srv := sseServer(t, "text/event-stream", func(w http.ResponseWriter, f http.Flusher, r *http.Request) {
			f.Flush()
			<-r.Context().Done()
		})
		start := time.Now()
		lines := runBridge(t, New(Options{Endpoint: srv.URL, IdleTimeout: idle}), toolCall(3))
		if len(lines) != 1 || !strings.Contains(lines[0], "idle timeout") {
			t.Fatalf("want an idle-timeout error, got %q", lines)
		}
		if d := time.Since(start); d > 3*time.Second {
			t.Fatalf("idle stream took %v to abort", d)
		}
	})
}

func TestReadSSEStopsWhenCallbackDeclines(t *testing.T) {
	var got []string
	err := readSSE(strings.NewReader("data: a\n\ndata: b\n\ndata: c\n\n"), func(m []byte) bool {
		got = append(got, string(m))
		return len(got) < 2
	})
	if err != nil || fmt.Sprint(got) != "[a b]" {
		t.Fatalf("got %q, %v; want [a b]", got, err)
	}
}

// Past the limit every further Read keeps failing; it never reports a
// negative count or resumes.
func TestBodyReaderStaysFailedPastLimit(t *testing.T) {
	br := newBodyReader(strings.NewReader("abcdef"), 4, time.Minute, func() {})
	defer br.stop()
	data, err := io.ReadAll(br)
	if string(data) != "abcd" || err != errResponseTooLarge {
		t.Fatalf("got %q, %v", data, err)
	}
	if n, err := br.Read(make([]byte, 8)); n != 0 || err != errResponseTooLarge {
		t.Fatalf("second read: %d, %v", n, err)
	}
}
