// Package mcpstdio bridges an MCP client that speaks the stdio transport to a
// BastionSQL Streamable HTTP endpoint (/mcp or /mcp-author).
//
// Each newline-delimited JSON-RPC message (or batch array) read from stdin is
// POSTed to the endpoint as one request; the JSON-RPC response (or batch
// response array) is written to stdout as one line. The BastionSQL server is
// stateless, so no session has to be kept.
package mcpstdio

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

// maxMessageBytes caps one stdin message, matching the server's request limit.
const maxMessageBytes = 2 * 1024 * 1024

// maxInFlight bounds concurrent requests so a slow tool call does not block
// pings and other calls, without opening unbounded connections.
const maxInFlight = 8

// defaultHTTPTimeout bounds one request so a stuck endpoint cannot hang the bridge.
const defaultHTTPTimeout = 120 * time.Second

// defaultShutdownGrace is how long in-flight requests may finish after stdin closes.
const defaultShutdownGrace = 2 * time.Second

// Options configure a Bridge.
type Options struct {
	// Endpoint is the full MCP URL, e.g. https://data.example.com/mcp?env=prod.
	Endpoint string
	// Token is sent as the bearer credential on every request.
	Token string
	// Headers are extra request headers, e.g. X-Delegated-User-Token.
	Headers map[string]string
	// HTTPClient defaults to a client with a 120s timeout.
	HTTPClient *http.Client
	// Log receives diagnostics; it must not be stdout. Defaults to io.Discard.
	Log io.Writer
	// ShutdownGrace is how long Run waits for in-flight requests after stdin
	// closes before cancelling them. Defaults to 2s.
	ShutdownGrace time.Duration
}

// Bridge forwards stdio JSON-RPC traffic to a Streamable HTTP endpoint.
type Bridge struct {
	opts Options

	mu              sync.Mutex // guards protocolVersion and serializes writes to out
	protocolVersion string
}

func New(opts Options) *Bridge {
	if opts.HTTPClient == nil {
		opts.HTTPClient = &http.Client{Timeout: defaultHTTPTimeout}
	}
	if opts.ShutdownGrace <= 0 {
		opts.ShutdownGrace = defaultShutdownGrace
	}
	if opts.Log == nil {
		opts.Log = io.Discard
	}
	return &Bridge{opts: opts}
}

// Run copies messages from in to the endpoint and responses to out until in
// reaches EOF or ctx is cancelled. After that it gives in-flight requests
// Options.ShutdownGrace to finish, then cancels them, so it always returns.
func (b *Bridge) Run(ctx context.Context, in io.Reader, out io.Writer) error {
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	var wg sync.WaitGroup
	err := b.read(runCtx, in, out, &wg)
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(b.opts.ShutdownGrace):
		cancel()
		<-done
	}
	return err
}

func (b *Bridge) read(ctx context.Context, in io.Reader, out io.Writer, wg *sync.WaitGroup) error {
	sc := bufio.NewScanner(in)
	sc.Buffer(make([]byte, 64*1024), maxMessageBytes)
	sem := make(chan struct{}, maxInFlight)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		msg := append([]byte(nil), line...)
		// initialize must finish first: it negotiates the protocol version
		// that later requests send in MCP-Protocol-Version.
		if isInitialize(msg) {
			b.forward(ctx, msg, out)
			continue
		}
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			return ctx.Err()
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			b.forward(ctx, msg, out)
		}()
	}
	if err := sc.Err(); err != nil {
		return fmt.Errorf("read stdin: %w", err)
	}
	return nil
}

type envelope struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  json.RawMessage `json:"error,omitempty"`
}

func isInitialize(msg []byte) bool {
	var e envelope
	return json.Unmarshal(msg, &e) == nil && e.Method == "initialize"
}

func isBatch(msg []byte) bool {
	return len(msg) > 0 && msg[0] == '['
}

func hasID(id json.RawMessage) bool {
	return len(id) > 0 && string(id) != "null"
}

func (b *Bridge) forward(ctx context.Context, msg []byte, out io.Writer) {
	batch := isBatch(msg)
	var req envelope
	var ids []json.RawMessage // request ids that expect a response
	if batch {
		var items []envelope
		_ = json.Unmarshal(msg, &items) // malformed batches are forwarded unchanged
		for _, it := range items {
			if hasID(it.ID) {
				ids = append(ids, it.ID)
			}
		}
	} else {
		_ = json.Unmarshal(msg, &req) // malformed input is forwarded unchanged
		if hasID(req.ID) {
			ids = []json.RawMessage{req.ID}
		}
	}
	fail := func(err error) { b.fail(out, ids, batch, err) }

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, b.opts.Endpoint, bytes.NewReader(msg))
	if err != nil {
		fail(err)
		return
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json, text/event-stream")
	if b.opts.Token != "" {
		httpReq.Header.Set("Authorization", "Bearer "+b.opts.Token)
	}
	for k, v := range b.opts.Headers {
		httpReq.Header.Set(k, v)
	}
	b.mu.Lock()
	if b.protocolVersion != "" {
		httpReq.Header.Set("MCP-Protocol-Version", b.protocolVersion)
	}
	b.mu.Unlock()

	resp, err := b.opts.HTTPClient.Do(httpReq)
	if err != nil {
		fail(err)
		return
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 32*1024*1024))
	if err != nil {
		fail(err)
		return
	}

	var messages [][]byte
	if strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		messages = sseData(body)
	} else if len(bytes.TrimSpace(body)) > 0 {
		messages = [][]byte{body}
	}
	if batch {
		b.writeBatch(out, ids, messages, resp.StatusCode)
		return
	}
	if len(messages) == 0 {
		if len(ids) > 0 {
			fail(fmt.Errorf("HTTP %d with no JSON-RPC response", resp.StatusCode))
		}
		return // 202 Accepted for a notification
	}
	for _, m := range messages {
		m = bytes.TrimSpace(m)
		var res envelope
		if json.Unmarshal(m, &res) != nil {
			fail(fmt.Errorf("HTTP %d with a non-JSON body", resp.StatusCode))
			continue
		}
		// Authentication failures happen before the server reads the body, so
		// they carry id null; restore the request id so the client can match it.
		if len(ids) > 0 && !hasID(res.ID) && len(res.Error) > 0 {
			m = withID(m, req.ID)
		}
		if req.Method == "initialize" && len(res.Result) > 0 {
			var r struct {
				ProtocolVersion string `json:"protocolVersion"`
			}
			if json.Unmarshal(res.Result, &r) == nil && r.ProtocolVersion != "" {
				b.mu.Lock()
				b.protocolVersion = r.ProtocolVersion
				b.mu.Unlock()
			}
		}
		b.write(out, m)
	}
}

// writeBatch emits the responses to a batch request as one JSON array line.
// The server answers with an array, or with one SSE event per message.
func (b *Bridge) writeBatch(out io.Writer, ids []json.RawMessage, messages [][]byte, status int) {
	var items []json.RawMessage
	for _, m := range messages {
		m = bytes.TrimSpace(m)
		var arr []json.RawMessage
		var one envelope
		switch {
		case json.Unmarshal(m, &arr) == nil:
			items = append(items, arr...)
		case json.Unmarshal(m, &one) == nil:
			items = append(items, m)
		default:
			b.fail(out, ids, true, fmt.Errorf("HTTP %d with a non-JSON body", status))
			return
		}
	}
	if len(items) == 0 {
		if len(ids) > 0 {
			b.fail(out, ids, true, fmt.Errorf("HTTP %d with no JSON-RPC response", status))
		}
		return // only notifications
	}
	// A failure before the server reads the batch (e.g. authentication) is one
	// error with id null; answer every request with it so each id is matched.
	if len(items) == 1 && len(ids) > 0 {
		var res envelope
		if json.Unmarshal(items[0], &res) == nil && !hasID(res.ID) && len(res.Error) > 0 {
			single := items[0]
			items = items[:0]
			for _, id := range ids {
				items = append(items, withID(single, id))
			}
		}
	}
	line, err := json.Marshal(items)
	if err != nil {
		b.fail(out, ids, true, err)
		return
	}
	b.write(out, line)
}

// sseData extracts the data payload of each event in an SSE body.
func sseData(body []byte) [][]byte {
	var out [][]byte
	var cur []byte
	flush := func() {
		if len(cur) > 0 {
			out = append(out, cur)
			cur = nil
		}
	}
	for _, line := range bytes.Split(body, []byte("\n")) {
		line = bytes.TrimRight(line, "\r")
		switch {
		case len(line) == 0:
			flush()
		case bytes.HasPrefix(line, []byte("data:")):
			if cur != nil {
				cur = append(cur, '\n')
			}
			cur = append(cur, bytes.TrimPrefix(bytes.TrimPrefix(line, []byte("data:")), []byte(" "))...)
		}
	}
	flush()
	return out
}

func withID(msg []byte, id json.RawMessage) []byte {
	var m map[string]json.RawMessage
	if json.Unmarshal(msg, &m) != nil {
		return msg
	}
	m["id"] = id
	b, err := json.Marshal(m)
	if err != nil {
		return msg
	}
	return b
}

// fail logs err and answers each request id with a JSON-RPC error: one object
// for a single request, one array line for a batch. Notifications get nothing.
func (b *Bridge) fail(out io.Writer, ids []json.RawMessage, batch bool, err error) {
	_, _ = fmt.Fprintf(b.opts.Log, "bastionsql mcp-stdio: %v\n", err)
	if len(ids) == 0 {
		return
	}
	errs := make([]map[string]any, 0, len(ids))
	for _, id := range ids {
		errs = append(errs, map[string]any{
			"jsonrpc": "2.0",
			"id":      id,
			"error":   map[string]any{"code": -32603, "message": "BastionSQL endpoint unreachable: " + err.Error()},
		})
	}
	var resp []byte
	if batch {
		resp, _ = json.Marshal(errs)
	} else {
		resp, _ = json.Marshal(errs[0])
	}
	b.write(out, resp)
}

func (b *Bridge) write(out io.Writer, msg []byte) {
	compact := new(bytes.Buffer)
	if json.Compact(compact, msg) != nil {
		compact.Reset()
		compact.Write(bytes.ReplaceAll(msg, []byte("\n"), nil))
	}
	compact.WriteByte('\n')
	b.mu.Lock()
	defer b.mu.Unlock()
	_, _ = out.Write(compact.Bytes())
}
