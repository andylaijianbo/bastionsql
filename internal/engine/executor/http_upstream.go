package executor

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

var placeholderRe = regexp.MustCompile(`\{([A-Za-z_][A-Za-z0-9_]*)\}|:([A-Za-z_][A-Za-z0-9_]*)`)

const maxUpstreamResponseBytes = 4 * 1024 * 1024

type HTTPUpstreamExecutor struct {
	netGuard *datasource.NetGuard
	cb       *guardrails.CircuitBreaker
	client   *http.Client
}

func NewHTTPUpstreamExecutor(netGuard *datasource.NetGuard) *HTTPUpstreamExecutor {
	if netGuard == nil {
		netGuard = datasource.NewNetGuard(nil, false)
	}
	exec := &HTTPUpstreamExecutor{netGuard: netGuard, cb: guardrails.NewCircuitBreaker(5, 15*time.Second)}
	exec.client = &http.Client{
		Transport: &http.Transport{
			DialContext: netGuard.DialContext, MaxIdleConns: 128, MaxIdleConnsPerHost: 16,
			IdleConnTimeout: 90 * time.Second, TLSHandshakeTimeout: 10 * time.Second, ResponseHeaderTimeout: 30 * time.Second,
		},
		CheckRedirect: func(nextReq *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return berr.New(berr.CodeForbidden, "Too many upstream redirects")
			}
			if nextReq.URL.Scheme != "http" && nextReq.URL.Scheme != "https" {
				return berr.New(berr.CodeForbidden, "Upstream redirect scheme must be http or https")
			}
			if err := exec.netGuard.ValidateHost(nextReq.URL.Hostname()); err != nil {
				return err
			}
			if len(via) > 0 && !(strings.EqualFold(via[len(via)-1].URL.Scheme, nextReq.URL.Scheme) && strings.EqualFold(via[len(via)-1].URL.Host, nextReq.URL.Host)) {
				for h := range nextReq.Header {
					if eq := strings.ToLower(h); eq == "authorization" || eq == "cookie" || eq == "proxy-authorization" || strings.HasPrefix(eq, "x-api-") {
						nextReq.Header.Del(h)
					}
				}
			}
			return nil
		},
	}
	return exec
}

func (e *HTTPUpstreamExecutor) Kind() contract.CapabilityKind { return contract.KindHTTPUpstream }

func (e *HTTPUpstreamExecutor) Execute(ctx context.Context, execCtx ExecutionContext) (ExecutionOutcome, error) {
	if execCtx.Definition == nil || execCtx.Definition.API.Upstream == nil || strings.TrimSpace(execCtx.Definition.API.Upstream.URL) == "" {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "http-upstream API requires api.upstream.url")
	}
	up := execCtx.Definition.API.Upstream
	resolvedURL, err := resolveUpstreamPlaceholders(strings.TrimSpace(up.URL), execCtx.Params)
	if err != nil {
		return ExecutionOutcome{}, err
	}
	parsedURL, err := url.Parse(resolvedURL)
	if err != nil || (parsedURL.Scheme != "http" && parsedURL.Scheme != "https") {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "Upstream URL must use http or https scheme")
	}
	if err := e.netGuard.ValidateHost(parsedURL.Hostname()); err != nil {
		return ExecutionOutcome{}, err
	}
	method := strings.ToUpper(strings.TrimSpace(up.Method))
	if method == "" {
		method = strings.ToUpper(strings.TrimSpace(execCtx.Definition.API.Method))
	}
	if method == "" {
		method = http.MethodGet
	}
	readOnly := method == http.MethodGet || method == http.MethodHead || method == http.MethodOptions
	if !readOnly {
		switch execCtx.Mode {
		case "dry-run":
			return ExecutionOutcome{
				Rows:     []map[string]any{},
				Metadata: map[string]any{"dryRun": true, "dispatched": false, "method": method},
			}, nil
		case "debug":
			return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "use dry-run to preview a mutating HTTP upstream method")
		}
	}
	cbKey := parsedURL.Scheme + "://" + parsedURL.Host
	cbToken, err := e.cb.AllowToken(cbKey)
	if err != nil {
		return ExecutionOutcome{}, err
	}
	// A call that ends without a recorded outcome (including caller
	// cancellation) only releases its half-open probe; it never counts as an
	// upstream failure.
	cbHandled := false
	defer func() {
		if !cbHandled {
			e.cb.ReleaseProbeToken(cbKey, cbToken)
		}
	}()
	timeoutMs := contract.EffectiveTimeoutMs(execCtx.TimeoutMs)
	maxRows := contract.EffectiveMaxRows(execCtx.MaxRows)
	var bodyReader io.Reader
	if method != http.MethodGet && method != http.MethodHead && execCtx.Params != nil {
		b, err := json.Marshal(execCtx.Params)
		if err != nil {
			return ExecutionOutcome{}, err
		}
		bodyReader = bytes.NewReader(b)
	}
	reqCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, method, parsedURL.String(), bodyReader)
	if err != nil {
		slog.Warn("build upstream request", "error", err)
		return ExecutionOutcome{}, berr.Internal(berr.CodeValidationFailed,
			"Invalid upstream request: HTTP method must be a valid token (for example GET, POST, PUT, PATCH or DELETE) and the upstream URL must be an absolute http:// or https:// URL", err)
	}
	for k, v := range up.Headers {
		req.Header.Set(k, v)
	}
	if bodyReader != nil && req.Header.Get("Content-Type") == "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := e.client.Do(req)
	if err != nil {
		if errors.Is(ctx.Err(), context.Canceled) {
			return ExecutionOutcome{}, errUpstreamCanceled()
		}
		if be, ok := berr.AsBastionError(err); ok {
			if be.Code == berr.CodeDatasourceUnavailable || be.Code == berr.CodeTimeout {
				cbHandled = true
				e.cb.RecordFailureToken(cbKey, cbToken)
			}
			return ExecutionOutcome{}, be
		}
		cbHandled = true
		e.cb.RecordFailureToken(cbKey, cbToken)
		if reqCtx.Err() != nil {
			return ExecutionOutcome{}, berr.New(berr.CodeTimeout, fmt.Sprintf("Upstream HTTP call timed out after %d ms", timeoutMs), map[string]any{"retry": true})
		}
		return ExecutionOutcome{}, berr.Internal(berr.CodeExecutionFailed, "Upstream HTTP request failed", err)
	}
	defer func() { _ = resp.Body.Close() }()
	bodyBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxUpstreamResponseBytes+1))
	if err != nil {
		if errors.Is(ctx.Err(), context.Canceled) {
			return ExecutionOutcome{}, errUpstreamCanceled()
		}
		cbHandled = true
		e.cb.RecordFailureToken(cbKey, cbToken)
		return ExecutionOutcome{}, berr.Internal(berr.CodeExecutionFailed, "Read upstream response failed", err)
	}
	if len(bodyBytes) > maxUpstreamResponseBytes {
		return ExecutionOutcome{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Upstream response exceeded %d byte limit", maxUpstreamResponseBytes))
	}
	if resp.StatusCode >= 500 {
		cbHandled = true
		e.cb.RecordFailureToken(cbKey, cbToken)
		return ExecutionOutcome{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Upstream returned HTTP %d", resp.StatusCode), map[string]any{"retry": true})
	}
	cbHandled = true
	e.cb.RecordSuccessToken(cbKey, cbToken)
	if resp.StatusCode >= 400 {
		return ExecutionOutcome{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Upstream returned HTTP %d", resp.StatusCode))
	}
	var decoded any
	if json.Unmarshal(bodyBytes, &decoded) != nil {
		return ExecutionOutcome{Rows: []map[string]any{{"body": string(bodyBytes)}}, RowCount: 1}, nil
	}
	rows, truncated := decodeUpstreamRows(decoded, maxRows)
	return ExecutionOutcome{Rows: rows, RowCount: len(rows), Truncated: truncated}, nil
}

// errUpstreamCanceled reports that the caller abandoned the request. It is
// neither a timeout nor an upstream failure, so it is not retried and is not
// recorded against the circuit.
func errUpstreamCanceled() error {
	return berr.New(berr.CodeExecutionFailed, "Upstream HTTP request canceled by caller", map[string]any{"retry": false})
}

func decodeUpstreamRows(decoded any, maxRows int) ([]map[string]any, bool) {
	sliceToRows := func(items []any, wrapPrimitives bool) ([]map[string]any, bool) {
		rows := make([]map[string]any, 0, min(len(items), maxRows))
		for _, item := range items {
			if len(rows) >= maxRows {
				return rows, true
			}
			if m, ok := item.(map[string]any); ok {
				rows = append(rows, m)
			} else if wrapPrimitives {
				rows = append(rows, map[string]any{"value": item})
			}
		}
		return rows, false
	}
	switch val := decoded.(type) {
	case []any:
		return sliceToRows(val, true)
	case map[string]any:
		if ds, ok := val["data"].([]any); ok {
			return sliceToRows(ds, false)
		}
		return []map[string]any{val}, false
	default:
		return []map[string]any{{"value": val}}, false
	}
}

func resolveUpstreamPlaceholders(rawURL string, params map[string]any) (string, error) {
	matches := placeholderRe.FindAllStringSubmatchIndex(rawURL, -1)
	if len(matches) == 0 {
		return rawURL, nil
	}
	queryStart := strings.IndexByte(rawURL, '?')
	var b strings.Builder
	b.Grow(len(rawURL) + 32)
	last := 0
	for _, m := range matches {
		b.WriteString(rawURL[last:m[0]])
		key := rawURL[m[4]:m[5]]
		if m[2] >= 0 {
			key = rawURL[m[2]:m[3]]
		}
		val, ok := any(nil), false
		if params != nil {
			val, ok = params[key]
		}
		if !ok || val == nil {
			return "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("Missing upstream URL parameter %q", key), map[string]any{"field": key})
		}
		s := fmt.Sprint(val)
		if queryStart >= 0 && m[0] > queryStart {
			b.WriteString(url.QueryEscape(s))
		} else {
			if strings.Contains(s, "..") || strings.ContainsAny(s, "/\\") {
				return "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsafe path segment in upstream URL parameter %q", key), map[string]any{"field": key})
			}
			b.WriteString(url.PathEscape(s))
		}
		last = m[1]
	}
	b.WriteString(rawURL[last:])
	return b.String(), nil
}
