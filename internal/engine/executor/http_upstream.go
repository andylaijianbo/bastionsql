package executor

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
)

var placeholderRe = regexp.MustCompile(`\{([A-Za-z_][A-Za-z0-9_]*)\}|:([A-Za-z_][A-Za-z0-9_]*)`)

const maxUpstreamResponseBytes = 4 * 1024 * 1024

// HTTPUpstreamExecutor calls governed upstream HTTP services with DialContext DNS IP Pinning
// and redirect-hop SSRF validation.
type HTTPUpstreamExecutor struct {
	netGuard *datasource.NetGuard
}

func NewHTTPUpstreamExecutor(netGuard *datasource.NetGuard) *HTTPUpstreamExecutor {
	if netGuard == nil {
		netGuard = datasource.NewNetGuard(nil, false)
	}
	return &HTTPUpstreamExecutor{netGuard: netGuard}
}

func (e *HTTPUpstreamExecutor) Kind() contract.CapabilityKind {
	return contract.KindHTTPUpstream
}

func (e *HTTPUpstreamExecutor) Execute(ctx context.Context, execCtx ExecutionContext) (ExecutionOutcome, error) {
	if execCtx.Definition == nil || execCtx.Definition.API.Upstream == nil {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "http-upstream API requires api.upstream configuration")
	}
	up := execCtx.Definition.API.Upstream
	rawURL := strings.TrimSpace(up.URL)
	if rawURL == "" {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "api.upstream.url is required")
	}

	resolvedURL := placeholderRe.ReplaceAllStringFunc(rawURL, func(tok string) string {
		var key string
		if strings.HasPrefix(tok, "{") {
			key = tok[1 : len(tok)-1]
		} else {
			key = tok[1:]
		}
		if execCtx.Params != nil {
			if val, ok := execCtx.Params[key]; ok && val != nil {
				return url.QueryEscape(fmt.Sprint(val))
			}
		}
		return ""
	})

	parsedURL, err := url.Parse(resolvedURL)
	if err != nil || (parsedURL.Scheme != "http" && parsedURL.Scheme != "https") {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "Upstream URL must use http or https scheme")
	}
	if err := e.netGuard.ValidateHost(parsedURL.Hostname()); err != nil {
		return ExecutionOutcome{}, err
	}

	timeoutMs := execCtx.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = 3000
	}
	maxRows := execCtx.MaxRows
	if maxRows <= 0 {
		maxRows = 100
	}

	method := strings.ToUpper(strings.TrimSpace(up.Method))
	if method == "" {
		method = strings.ToUpper(strings.TrimSpace(execCtx.Definition.API.Method))
	}
	if method == "" {
		method = http.MethodGet
	}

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
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Build upstream request: %v", err))
	}
	for k, v := range up.Headers {
		req.Header.Set(k, v)
	}
	if bodyReader != nil && req.Header.Get("Content-Type") == "" {
		req.Header.Set("Content-Type", "application/json")
	}

	client := &http.Client{
		Timeout: time.Duration(timeoutMs) * time.Millisecond,
		Transport: &http.Transport{
			DialContext: e.netGuard.DialContext,
		},
		CheckRedirect: func(nextReq *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return berr.New(berr.CodeForbidden, "Too many upstream redirects")
			}
			return e.netGuard.ValidateHost(nextReq.URL.Hostname())
		},
	}

	resp, err := client.Do(req)
	if err != nil {
		if be, ok := berr.AsBastionError(err); ok {
			return ExecutionOutcome{}, be
		}
		if reqCtx.Err() != nil {
			return ExecutionOutcome{}, berr.New(berr.CodeTimeout, fmt.Sprintf("Upstream HTTP call timed out after %d ms", timeoutMs), map[string]any{"retry": true})
		}
		return ExecutionOutcome{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Upstream HTTP request failed: %v", err))
	}
	defer func() { _ = resp.Body.Close() }()

	bodyBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxUpstreamResponseBytes))
	if err != nil {
		return ExecutionOutcome{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Read upstream response: %v", err))
	}
	if resp.StatusCode >= 400 {
		return ExecutionOutcome{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Upstream returned HTTP %d", resp.StatusCode))
	}

	var decoded any
	if err := json.Unmarshal(bodyBytes, &decoded); err != nil {
		return ExecutionOutcome{
			Rows:      []map[string]any{{"body": string(bodyBytes)}},
			RowCount:  1,
			Truncated: false,
		}, nil
	}

	var rows []map[string]any
	truncated := false
	switch val := decoded.(type) {
	case []any:
		for _, item := range val {
			if len(rows) >= maxRows {
				truncated = true
				break
			}
			if m, ok := item.(map[string]any); ok {
				rows = append(rows, m)
			} else {
				rows = append(rows, map[string]any{"value": item})
			}
		}
	case map[string]any:
		if dataSlice, ok := val["data"].([]any); ok {
			for _, item := range dataSlice {
				if len(rows) >= maxRows {
					truncated = true
					break
				}
				if m, ok := item.(map[string]any); ok {
					rows = append(rows, m)
				}
			}
		} else {
			rows = []map[string]any{val}
		}
	default:
		rows = []map[string]any{{"value": val}}
	}
	if rows == nil {
		rows = []map[string]any{}
	}

	return ExecutionOutcome{
		Rows:      rows,
		RowCount:  len(rows),
		Truncated: truncated,
	}, nil
}
