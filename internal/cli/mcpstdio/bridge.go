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
//
// Up to maxInFlight requests run at once and up to maxPending more wait in a
// queue. Stdin is always read, so a cancellation is seen even when every slot
// is busy; a request arriving with the queue full is rejected at once.
package mcpstdio

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// maxMessageBytes caps one stdin message, matching the server's request limit.
const maxMessageBytes = 2 * 1024 * 1024

// defaultMaxResponseBytes caps one HTTP response body, including all its SSE events.
const defaultMaxResponseBytes = 32 * 1024 * 1024

// maxInFlight bounds concurrent requests so a slow tool call does not block
// pings and other calls, without opening unbounded connections.
const maxInFlight = 8

// maxPending bounds requests waiting for an in-flight slot. Past it a request
// is rejected instead of blocking stdin, so cancellations are always read.
const maxPending = 256

// defaultResponseHeaderTimeout bounds the wait for response headers. A JSON
// (non-streamed) tool call sends them only when it finishes, and the server
// caps a call at 120s.
const defaultResponseHeaderTimeout = 150 * time.Second

// defaultIdleTimeout bounds the gap between bytes of a response body, so a
// dead stream is dropped while a long call that keeps sending progress or
// keepalives is not cut off.
const defaultIdleTimeout = 150 * time.Second

// metaKeyProtocolVersion is the per-request protocol version (SEP-2575). The
// server requires a matching MCP-Protocol-Version header on such requests.
const metaKeyProtocolVersion = "io.modelcontextprotocol/protocolVersion"

// minVersionForStandardHeaders is the first protocol version whose server
// requires the Mcp-Method and Mcp-Name headers to mirror the body. Versions
// are dates, so they compare as strings.
const minVersionForStandardHeaders = "2026-07-28"

// JSON-RPC error codes written by the bridge itself.
const (
	codeInternalError    = -32603
	codeRequestCancelled = -32800
)

var (
	errResponseTooLarge = errors.New("response exceeds the size limit")
	errIdleTimeout      = errors.New("response stalled: no data within the idle timeout")
)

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
	// HTTPClient defaults to a client with no overall timeout, so long
	// streamed calls are not cut off, that waits at most 150s for response
	// headers. A caller-supplied client is used as is.
	HTTPClient *http.Client
	// IdleTimeout aborts a response whose body sends no bytes for this long.
	// It applies to every client. Defaults to 150s.
	IdleTimeout time.Duration
	// MaxResponseBytes caps one response body; a larger one is answered with
	// an error. Defaults to 32 MiB.
	MaxResponseBytes int64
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
		t := http.DefaultTransport.(*http.Transport).Clone()
		t.ResponseHeaderTimeout = defaultResponseHeaderTimeout
		opts.HTTPClient = &http.Client{Transport: t}
	}
	if opts.IdleTimeout <= 0 {
		opts.IdleTimeout = defaultIdleTimeout
	}
	if opts.MaxResponseBytes <= 0 {
		opts.MaxResponseBytes = defaultMaxResponseBytes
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

// job is a request waiting for, or holding, an in-flight slot.
type job struct {
	ctx context.Context
	msg []byte
	req request
	c   *call
}

func (b *Bridge) read(ctx context.Context, in io.Reader, out io.Writer, wg *sync.WaitGroup) error {
	sc := bufio.NewScanner(in)
	sc.Buffer(make([]byte, 64*1024), maxMessageBytes)
	pending := make(chan job, maxPending)
	defer close(pending) // workers drain what is left, then exit
	for range maxInFlight {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range pending {
				b.run(j, out)
			}
		}()
	}
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		msg := append([]byte(nil), line...)
		req := parseRequest(msg)
		if req.env.Method == "notifications/cancelled" && !hasID(req.env.ID) {
			b.cancelCall(req.env.Params)
			continue
		}
		// initialize must finish first: it negotiates the protocol version
		// that later requests send in MCP-Protocol-Version. Stdin is not read
		// meanwhile, so it cannot be cancelled and is not tracked.
		if req.env.Method == "initialize" {
			b.forward(ctx, msg, req, out, nil)
			continue
		}
		// Register before queueing so a cancellation read next from stdin
		// always finds the request, even before it gets a slot.
		callCtx, c := b.track(ctx, req.env.ID)
		select {
		case pending <- job{ctx: callCtx, msg: msg, req: req, c: c}:
		default:
			b.untrack(c)
			_, _ = fmt.Fprintf(b.opts.Log, "bastionsql mcp-stdio: rejecting request, %d already pending\n", maxPending)
			b.writeErrors(out, nil, req, codeInternalError, fmt.Sprintf("BastionSQL bridge overloaded: more than %d requests pending", maxPending))
		}
	}
	if err := sc.Err(); err != nil {
		return fmt.Errorf("read stdin: %w", err)
	}
	return nil
}

// run forwards j once it holds a slot. A request cancelled while queued, by
// the client or by shutdown, is never sent.
func (b *Bridge) run(j job, out io.Writer) {
	defer b.untrack(j.c)
	if j.ctx.Err() != nil {
		b.writeErrors(out, j.c, j.req, codeRequestCancelled, "Request cancelled before it was sent")
		return
	}
	b.forward(j.ctx, j.msg, j.req, out, j.c)
}

// request is what the bridge needs to know about one stdin message.
type request struct {
	batch bool
	env   envelope          // the single request; zero for a batch
	ids   []json.RawMessage // request ids that expect a response
	// protocolVersion is the first per-request _meta protocol version, which
	// the MCP-Protocol-Version header must match.
	protocolVersion string
}

// parseRequest reads msg leniently: malformed input is still forwarded
// unchanged and answered by the server.
func parseRequest(msg []byte) request {
	r := request{batch: isBatch(msg)}
	var items []envelope
	if r.batch {
		_ = json.Unmarshal(msg, &items)
	} else {
		_ = json.Unmarshal(msg, &r.env)
		items = []envelope{r.env}
	}
	for _, it := range items {
		if hasID(it.ID) {
			r.ids = append(r.ids, it.ID)
		}
		if r.protocolVersion == "" {
			r.protocolVersion = metaProtocolVersion(it.Params)
		}
	}
	return r
}

// setStandardHeaders mirrors the method and, for tools/call, prompts/get and
// resources/read, the target name into headers, as the server checks them
// against the body. Values that are not plain header-safe ASCII are sent
// Base64-wrapped. Mcp-Param-* headers are not set: no BastionSQL tool
// declares x-mcp-header parameters.
func setStandardHeaders(h http.Header, e envelope) {
	if e.Method == "" {
		return
	}
	h.Set("Mcp-Method", e.Method)
	var p struct {
		Name *string `json:"name"`
		URI  *string `json:"uri"`
	}
	_ = json.Unmarshal(e.Params, &p)
	name := p.Name
	if e.Method == "resources/read" {
		name = p.URI
	} else if e.Method != "tools/call" && e.Method != "prompts/get" {
		name = nil
	}
	if name != nil {
		h.Set("Mcp-Name", encodeHeaderValue(*name))
	}
}

const base64Prefix, base64Suffix = "=?base64?", "?="

func encodeHeaderValue(s string) string {
	wrap := strings.HasPrefix(s, base64Prefix) && strings.HasSuffix(s, base64Suffix)
	if n := len(s); n > 0 && (s[0] == ' ' || s[0] == '\t' || s[n-1] == ' ' || s[n-1] == '\t') {
		wrap = true
	}
	for i := 0; i < len(s) && !wrap; i++ {
		wrap = s[i] < 0x20 || s[i] > 0x7e
	}
	if !wrap {
		return s
	}
	return base64Prefix + base64.StdEncoding.EncodeToString([]byte(s)) + base64Suffix
}

func metaProtocolVersion(params json.RawMessage) string {
	var p struct {
		Meta map[string]json.RawMessage `json:"_meta"`
	}
	if json.Unmarshal(params, &p) != nil {
		return ""
	}
	var v string
	_ = json.Unmarshal(p.Meta[metaKeyProtocolVersion], &v)
	return v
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
// At most one response is written per request.
func (b *Bridge) forward(ctx context.Context, msg []byte, req request, out io.Writer, c *call) {
	fail := func(err error) { b.fail(out, c, req, err) }
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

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
	// A request carrying its own _meta protocol version (2026-07-28 and
	// later) must send that version; others send the one initialize
	// negotiated. The per-request version is not cached: it would make the
	// server demand _meta on later requests that do not carry it.
	version := req.protocolVersion
	if version == "" {
		b.mu.Lock()
		version = b.protocolVersion
		b.mu.Unlock()
	}
	if version != "" {
		httpReq.Header.Set("MCP-Protocol-Version", version)
	}
	if !req.batch && version >= minVersionForStandardHeaders {
		setStandardHeaders(httpReq.Header, req.env)
	}

	resp, err := b.opts.HTTPClient.Do(httpReq)
	if err != nil {
		fail(err)
		return
	}
	defer func() { _ = resp.Body.Close() }()
	body := newBodyReader(resp.Body, b.opts.MaxResponseBytes, b.opts.IdleTimeout, cancel)
	defer body.stop()
	sse := isEventStream(resp.Header.Get("Content-Type"))

	if req.batch {
		data, err := io.ReadAll(body)
		if err != nil {
			fail(err)
			return
		}
		var messages [][]byte
		if sse {
			_ = readSSE(bytes.NewReader(data), func(m []byte) bool { messages = append(messages, m); return true })
		} else if len(bytes.TrimSpace(data)) > 0 {
			messages = [][]byte{data}
		}
		b.writeBatch(out, req, messages, resp.StatusCode)
		return
	}

	answered := false // a response or error for the request was written
	// handle writes one message and reports whether to keep reading.
	handle := func(m []byte) bool {
		m = bytes.TrimSpace(m)
		if !json.Valid(m) {
			fail(fmt.Errorf("HTTP %d with a non-JSON body", resp.StatusCode))
			answered = true
			return false
		}
		var res envelope
		if len(m) == 0 || m[0] != '{' || json.Unmarshal(m, &res) != nil {
			return true // null, an array or a scalar: not a JSON-RPC message
		}
		if res.Method != "" {
			b.write(out, c, m) // a notification such as progress, or a server request
			return true
		}
		if !hasID(res.ID) && len(res.Error) == 0 && len(res.Result) == 0 {
			return true // e.g. {}: nothing to deliver
		}
		if hasID(res.ID) && canonicalID(res.ID) != canonicalID(req.env.ID) {
			_, _ = fmt.Fprintf(b.opts.Log, "bastionsql mcp-stdio: ignoring response for unexpected id %s\n", canonicalID(res.ID))
			return true
		}
		// Authentication failures happen before the server reads the body, so
		// they carry id null; restore the request id so the client can match it.
		if len(req.ids) > 0 && !hasID(res.ID) {
			m = withID(m, req.env.ID)
		}
		if req.env.Method == "initialize" && len(res.Result) > 0 {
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
		answered = true
		return false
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
	case answered || len(req.ids) == 0:
		// done; a notification gets 202 Accepted and no reply
	case err != nil:
		fail(err)
	default:
		fail(fmt.Errorf("HTTP %d with no JSON-RPC response", resp.StatusCode))
	}
}

// isEventStream reports whether a Content-Type names an SSE stream; media
// types are case-insensitive and may carry parameters.
func isEventStream(contentType string) bool {
	mt, _, err := mime.ParseMediaType(contentType)
	if err != nil {
		return strings.HasPrefix(strings.ToLower(strings.TrimSpace(contentType)), "text/event-stream")
	}
	return mt == "text/event-stream"
}

// bodyReader enforces the response size limit and idle timeout. Exceeding
// the limit is an error rather than EOF, so a truncated event or body is
// never mistaken for a complete one.
type bodyReader struct {
	r         io.Reader
	remaining int64
	idle      time.Duration
	timer     *time.Timer
	timedOut  atomic.Bool
}

// newBodyReader calls cancel, which must abort the request, when no bytes
// arrive for idle.
func newBodyReader(r io.Reader, limit int64, idle time.Duration, cancel context.CancelFunc) *bodyReader {
	br := &bodyReader{r: r, remaining: limit, idle: idle}
	br.timer = time.AfterFunc(idle, func() { br.timedOut.Store(true); cancel() })
	return br
}

func (br *bodyReader) Read(p []byte) (int, error) {
	if br.remaining < 0 {
		return 0, errResponseTooLarge
	}
	if int64(len(p)) > br.remaining+1 {
		p = p[:br.remaining+1] // one byte past the limit detects overflow
	}
	n, err := br.r.Read(p)
	br.timer.Reset(br.idle)
	if br.remaining -= int64(n); br.remaining < 0 {
		return n - 1, errResponseTooLarge
	}
	if err != nil && err != io.EOF && br.timedOut.Load() {
		err = errIdleTimeout
	}
	return n, err
}

func (br *bodyReader) stop() { br.timer.Stop() }

// writeBatch emits the responses to a batch request as one JSON array line.
// The server answers with an array, or with one SSE event per message.
func (b *Bridge) writeBatch(out io.Writer, req request, messages [][]byte, status int) {
	ids := req.ids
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
			b.fail(out, nil, req, fmt.Errorf("HTTP %d with a non-JSON body", status))
			return
		}
	}
	if len(items) == 0 {
		if len(ids) > 0 {
			b.fail(out, nil, req, fmt.Errorf("HTTP %d with no JSON-RPC response", status))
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
		b.fail(out, nil, req, err)
		return
	}
	b.write(out, nil, line)
}

// readSSE parses a text/event-stream body and calls fn with the data of each
// event as soon as the event ends, and stops early once fn returns false.
// Lines end in LF or CRLF; comments and fields other than data are ignored;
// pending data is dispatched at EOF but not after a read error, which is
// returned.
func readSSE(r io.Reader, fn func([]byte) bool) error {
	br := bufio.NewReader(r)
	var data []byte
	pending := false
	dispatch := func() bool {
		more := true
		if pending && len(data) > 0 {
			more = fn(data)
		}
		data, pending = nil, false
		return more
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
			if !dispatch() {
				return nil
			}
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
	if json.Unmarshal(msg, &m) != nil || m == nil {
		return msg
	}
	m["id"] = id
	b, err := json.Marshal(m)
	if err != nil {
		return msg
	}
	return b
}

// fail logs err and answers each request id with a JSON-RPC error.
func (b *Bridge) fail(out io.Writer, c *call, req request, err error) {
	if b.isCancelled(c) {
		return // the client cancelled the call; the HTTP error is expected
	}
	_, _ = fmt.Fprintf(b.opts.Log, "bastionsql mcp-stdio: %v\n", err)
	b.writeErrors(out, c, req, codeInternalError, "BastionSQL endpoint unreachable: "+err.Error())
}

// writeErrors answers each request id with a JSON-RPC error: one object for a
// single request, one array line for a batch. Notifications get nothing.
func (b *Bridge) writeErrors(out io.Writer, c *call, req request, code int, message string) {
	if len(req.ids) == 0 {
		return
	}
	errs := make([]map[string]any, 0, len(req.ids))
	for _, id := range req.ids {
		errs = append(errs, map[string]any{
			"jsonrpc": "2.0",
			"id":      id,
			"error":   map[string]any{"code": code, "message": message},
		})
	}
	var resp []byte
	if req.batch {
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
