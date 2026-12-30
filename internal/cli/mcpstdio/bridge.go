// Package mcpstdio bridges an MCP client that speaks the stdio transport to a
// BastionSQL Streamable HTTP endpoint (/mcp or /mcp-author).
//
// Each newline-delimited JSON-RPC message (or batch array) read from stdin is
// POSTed to the endpoint as one request; the JSON-RPC response (or batch
// response array) is written to stdout as one line. The BastionSQL server is
// stateless, so no session has to be kept.
//
// For a single request answered with an SSE stream, each event (for example a
// notifications/progress) is written to stdout as soon as it arrives. A
// notifications/cancelled from the client is not forwarded: it cancels the
// in-flight HTTP request it names, which stops the call on the server.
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

// maxResponseBytes caps one HTTP response body, including all its SSE events.
const maxResponseBytes = 32 * 1024 * 1024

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

	mu              sync.Mutex // guards protocolVersion, call.cancelled and serializes writes to out
	protocolVersion string

	callsMu sync.Mutex
	calls   map[string]*call // in-flight single requests by canonical id
}

// call is one in-flight single request that a client may cancel.
type call struct {
	key       string
	cancel    context.CancelFunc
	cancelled bool // set under Bridge.mu; suppresses all output for the call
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
	return &Bridge{opts: opts, calls: map[string]*call{}}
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
		var e envelope
		if !isBatch(msg) {
			_ = json.Unmarshal(msg, &e)
		}
		if e.Method == "notifications/cancelled" && !hasID(e.ID) {
			b.cancelCall(e.Params)
			continue
		}
		// initialize must finish first: it negotiates the protocol version
		// that later requests send in MCP-Protocol-Version. Stdin is not read
		// meanwhile, so it cannot be cancelled and is not tracked.
		if e.Method == "initialize" {
			b.forward(ctx, msg, out, nil)
			continue
		}
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			return ctx.Err()
		}
		// Register before the request starts so a cancellation read next
		// from stdin always finds it.
		callCtx, c := b.track(ctx, e.ID)
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			defer b.untrack(c)
			b.forward(callCtx, msg, out, c)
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
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  json.RawMessage `json:"error,omitempty"`
}

// canonicalID returns the compact form of a JSON-RPC id, or "" if id is
// absent, null or malformed.
func canonicalID(id json.RawMessage) string {
	if !hasID(id) {
		return ""
	}
	var buf bytes.Buffer
	if json.Compact(&buf, id) != nil {
		return ""
	}
	return buf.String()
}

// track registers a cancellable request for id. Requests without an id get
// the bridge context and a nil call.
func (b *Bridge) track(ctx context.Context, id json.RawMessage) (context.Context, *call) {
	key := canonicalID(id)
	if key == "" {
		return ctx, nil
	}
	callCtx, cancel := context.WithCancel(ctx)
	c := &call{key: key, cancel: cancel}
	b.callsMu.Lock()
	b.calls[key] = c // a reused id replaces the older registration
	b.callsMu.Unlock()
	return callCtx, c
}

// untrack releases c without dropping a newer request that reused its id.
func (b *Bridge) untrack(c *call) {
	if c == nil {
		return
	}
	b.callsMu.Lock()
	if b.calls[c.key] == c {
		delete(b.calls, c.key)
	}
	b.callsMu.Unlock()
	c.cancel()
}

// cancelCall handles a client notifications/cancelled. The stateless server
// cannot match a separate POST to the original call, so the bridge cancels the
// original HTTP request instead and never forwards the notification. Unknown
// or already finished ids and malformed params are ignored.
func (b *Bridge) cancelCall(params json.RawMessage) {
	var p struct {
		RequestID json.RawMessage `json:"requestId"`
	}
	_ = json.Unmarshal(params, &p)
	key := canonicalID(p.RequestID)
	b.callsMu.Lock()
	c := b.calls[key]
	delete(b.calls, key)
	b.callsMu.Unlock()
	if c == nil {
		_, _ = fmt.Fprintf(b.opts.Log, "bastionsql mcp-stdio: ignoring cancellation of unknown request %s\n", key)
		return
	}
	b.mu.Lock()
	c.cancelled = true
	b.mu.Unlock()
	c.cancel()
}

func isBatch(msg []byte) bool {
	return len(msg) > 0 && msg[0] == '['
}

func hasID(id json.RawMessage) bool {
	return len(id) > 0 && string(id) != "null"
}

// forward POSTs msg and writes the reply. c, if non-nil, is the client's
// handle for cancelling a single request; once cancelled nothing is written.
func (b *Bridge) forward(ctx context.Context, msg []byte, out io.Writer, c *call) {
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
	fail := func(err error) { b.fail(out, c, ids, batch, err) }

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
	body := io.LimitReader(resp.Body, maxResponseBytes)
	sse := strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream")

	if batch {
		data, err := io.ReadAll(body)
		if err != nil {
			fail(err)
			return
		}
		var messages [][]byte
		if sse {
			_ = readSSE(bytes.NewReader(data), func(m []byte) { messages = append(messages, m) })
		} else if len(bytes.TrimSpace(data)) > 0 {
			messages = [][]byte{data}
		}
		b.writeBatch(out, ids, messages, resp.StatusCode)
		return
	}

	answered := false // a response or error for the request was written
	handle := func(m []byte) {
		m = bytes.TrimSpace(m)
		var res envelope
		if json.Unmarshal(m, &res) != nil {
			fail(fmt.Errorf("HTTP %d with a non-JSON body", resp.StatusCode))
			answered = true
			return
		}
		if hasID(res.ID) || len(res.Error) > 0 {
			answered = true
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
		b.write(out, c, m)
	}

	if sse {
		// Write each event as it completes so progress reaches the client
		// before the final response.
		err = readSSE(body, handle)
	} else {
		var data []byte
		if data, err = io.ReadAll(body); err == nil && len(bytes.TrimSpace(data)) > 0 {
			handle(data)
		}
	}
	switch {
	case answered || len(ids) == 0:
		// done; a notification gets 202 Accepted and no reply
	case err != nil:
		fail(err)
	default:
		fail(fmt.Errorf("HTTP %d with no JSON-RPC response", resp.StatusCode))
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
			b.fail(out, nil, ids, true, fmt.Errorf("HTTP %d with a non-JSON body", status))
			return
		}
	}
	if len(items) == 0 {
		if len(ids) > 0 {
			b.fail(out, nil, ids, true, fmt.Errorf("HTTP %d with no JSON-RPC response", status))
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
		b.fail(out, nil, ids, true, err)
		return
	}
	b.write(out, nil, line)
}

// readSSE parses a text/event-stream body and calls fn with the data of each
// event as soon as the event ends. Lines end in LF or CRLF; comments and
// fields other than data are ignored; pending data is dispatched at EOF but
// not after a read error, which is returned.
func readSSE(r io.Reader, fn func([]byte)) error {
	br := bufio.NewReader(r)
	var data []byte
	pending := false
	dispatch := func() {
		if pending && len(data) > 0 {
			fn(data)
		}
		data, pending = nil, false
	}
	for {
		line, err := br.ReadBytes('\n')
		if err != nil && err != io.EOF {
			return err // drop the incomplete event
		}
		if err == io.EOF && len(line) == 0 {
			dispatch()
			return nil
		}
		line = bytes.TrimSuffix(bytes.TrimSuffix(line, []byte("\n")), []byte("\r"))
		if len(line) == 0 {
			dispatch()
			continue
		}
		if line[0] == ':' {
			continue
		}
		field, value, _ := bytes.Cut(line, []byte(":"))
		if string(field) != "data" {
			continue
		}
		value = bytes.TrimPrefix(value, []byte(" "))
		if pending {
			data = append(data, '\n')
		}
		data = append(data, value...)
		pending = true
	}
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
func (b *Bridge) fail(out io.Writer, c *call, ids []json.RawMessage, batch bool, err error) {
	if b.isCancelled(c) {
		return // the client cancelled the call; the HTTP error is expected
	}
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
	b.write(out, c, resp)
}

func (b *Bridge) isCancelled(c *call) bool {
	if c == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return c.cancelled
}

// write emits msg as one compact line, unless c was cancelled by the client.
func (b *Bridge) write(out io.Writer, c *call, msg []byte) {
	compact := new(bytes.Buffer)
	if json.Compact(compact, msg) != nil {
		compact.Reset()
		compact.Write(bytes.ReplaceAll(msg, []byte("\n"), nil))
	}
	compact.WriteByte('\n')
	b.mu.Lock()
	defer b.mu.Unlock()
	if c != nil && c.cancelled {
		return
	}
	_, _ = out.Write(compact.Bytes())
}
