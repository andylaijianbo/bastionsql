package pythonsandbox

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

// SidecarRunner executes Python transform scripts by calling an isolated HTTP
// sidecar worker (`POST <baseURL>/v1/transform`).
type SidecarRunner struct {
	endpoint string
	token    string
	client   *http.Client
}

// NewSidecarRunner validates baseURL and builds a sidecar client. Callers in
// production should pass an HTTP client from datasource.NetGuard.
func NewSidecarRunner(baseURL, token string, client *http.Client) (*SidecarRunner, error) {
	raw := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if raw == "" {
		return nil, errors.New("python sidecar URL is required")
	}
	parsed, err := url.Parse(raw)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return nil, fmt.Errorf("invalid python sidecar URL %q: must use http or https with a host", baseURL)
	}
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	return &SidecarRunner{
		endpoint: raw + "/v1/transform",
		token:    strings.TrimSpace(token),
		client:   client,
	}, nil
}

type sidecarRequest struct {
	Script    string `json:"script"`
	Payload   any    `json:"payload"`
	TimeoutMs int64  `json:"timeoutMs"`
	MemoryMB  int    `json:"memoryMB"`
}

// Transform POSTs script and payload to the sidecar worker and decodes the
// bounded JSON response into a Result.
func (s *SidecarRunner) Transform(ctx context.Context, script string, payload any, timeout time.Duration, memoryMB int) (Result, error) {
	if s == nil || s.endpoint == "" {
		return Result{}, berr.New(berr.CodeDatasourceUnavailable, "Python transform sidecar is not configured")
	}
	if strings.TrimSpace(script) == "" || len(script) > maxScriptBytes {
		return Result{}, berr.New(berr.CodeValidationFailed, "python.script must be between 1 and 65536 bytes")
	}
	if timeout < minimumTimeout {
		timeout = minimumTimeout
	}
	if memoryMB <= 0 {
		memoryMB = defaultMemoryMB
	}

	reqBody, err := json.Marshal(sidecarRequest{
		Script:    script,
		Payload:   payload,
		TimeoutMs: timeout.Milliseconds(),
		MemoryMB:  memoryMB,
	})
	if err != nil {
		return Result{}, berr.Internal(berr.CodeValidationFailed, "Encode python sidecar request", err)
	}

	runCtx, cancel := context.WithTimeout(ctx, timeout+timeoutGrace)
	defer cancel()

	req, err := http.NewRequestWithContext(runCtx, http.MethodPost, s.endpoint, bytes.NewReader(reqBody))
	if err != nil {
		return Result{}, berr.Internal(berr.CodeExecutionFailed, "Build python sidecar request", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if s.token != "" {
		req.Header.Set("Authorization", "Bearer "+s.token)
	}

	resp, err := s.client.Do(req)
	if err != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
			return Result{}, berr.New(berr.CodeTimeout, fmt.Sprintf("Python transform exceeded %s", timeout), map[string]any{"retry": false})
		}
		if errors.Is(ctx.Err(), context.Canceled) {
			return Result{}, berr.New(berr.CodeTimeout, "Python transform canceled", map[string]any{"retry": false})
		}
		return Result{}, berr.Internal(berr.CodeDatasourceUnavailable, "Python sidecar request failed", err)
	}
	defer func() { _ = resp.Body.Close() }()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOutputBytes+1))
	if err != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return Result{}, berr.New(berr.CodeTimeout, fmt.Sprintf("Python transform exceeded %s", timeout), map[string]any{"retry": false})
		}
		return Result{}, berr.Internal(berr.CodeExecutionFailed, "Read python sidecar response", err)
	}
	if len(body) > maxOutputBytes {
		return Result{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Python transform output exceeds %d bytes", maxOutputBytes))
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		detail := extractSidecarError(body)
		switch resp.StatusCode {
		case http.StatusRequestTimeout, http.StatusGatewayTimeout:
			return Result{}, berr.New(berr.CodeTimeout, fmt.Sprintf("Python transform exceeded %s", timeout), map[string]any{"retry": false})
		case http.StatusBadRequest, http.StatusUnprocessableEntity:
			return Result{}, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Python sidecar rejected request: %s", detail))
		default:
			return Result{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Python sidecar failed (%d): %s", resp.StatusCode, detail))
		}
	}
	return decodeResult(body)
}

func extractSidecarError(body []byte) string {
	var parsed struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(body, &parsed); err == nil && strings.TrimSpace(parsed.Error) != "" {
		return strings.TrimSpace(parsed.Error)
	}
	trimmed := strings.TrimSpace(string(body))
	if len(trimmed) > 512 {
		trimmed = trimmed[:512]
	}
	if trimmed == "" {
		return "unknown sidecar error"
	}
	return trimmed
}
