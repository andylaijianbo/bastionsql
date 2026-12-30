package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"text/tabwriter"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"
)

type cliOpts struct {
	Context string
	profile cliConfig
	Server  string
	Token   string
	Output  string
}

type cliConfig struct {
	DataServer       string `json:"dataServer,omitempty"`
	ConsumerTokenEnv string `json:"consumerTokenEnv,omitempty"`
	Environment      string `json:"environment,omitempty"`
	Server           string `json:"server"`
	Token            string `json:"token,omitempty"`
	Account          string `json:"account,omitempty"`
}

type projectConfig struct {
	Version            string   `yaml:"version"`
	Project            string   `yaml:"project"`
	Server             string   `yaml:"server"`
	DefaultEnvironment string   `yaml:"defaultEnvironment"`
	Contracts          []string `yaml:"contracts"`
	Components         []string `yaml:"components"`
}

var (
	projCfgMu     sync.Mutex
	projCfgLoaded bool
	projCfgCWD    string
	projCfgVal    projectConfig
	projCfgPath   string
)

func loadProjectConfig() (projectConfig, string) {
	cwd, err := os.Getwd()
	if err != nil {
		return projectConfig{}, ""
	}
	projCfgMu.Lock()
	if projCfgLoaded && projCfgCWD == cwd {
		pc, path := projCfgVal, projCfgPath
		projCfgMu.Unlock()
		return pc, path
	}
	projCfgMu.Unlock()

	var loadedCfg projectConfig
	var loadedPath string
	dir := cwd
	for {
		cand := filepath.Join(dir, "bastionsql.yaml")
		if raw, rErr := os.ReadFile(cand); rErr == nil {
			_ = yaml.Unmarshal(raw, &loadedCfg)
			loadedPath = cand
			break
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	projCfgMu.Lock()
	projCfgLoaded, projCfgCWD, projCfgVal, projCfgPath = true, cwd, loadedCfg, loadedPath
	projCfgMu.Unlock()
	return loadedCfg, loadedPath
}

func defaultProjectEnv(fallback string) string {
	pc, _ := loadProjectConfig()
	return text.FirstNonEmpty(pc.DefaultEnvironment, fallback)
}

func configFilePath() (string, error) {
	if override := strings.TrimSpace(os.Getenv("BASTION_CONFIG")); override != "" {
		return override, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".bastionsql", "config.json"), nil
}

type apiClient struct {
	headers http.Header
	server  string
	token   string
	output  string
	http    *http.Client
}

func newAPIClient(opts *cliOpts) *apiClient {
	cfg := opts.profile
	proj, _ := loadProjectConfig()
	srv := text.FirstNonEmpty(opts.Server, os.Getenv("BASTION_SERVER"), cfg.Server, proj.Server, defaultServer)
	savedToken := cfg.Token
	if strings.TrimRight(srv, "/") != strings.TrimRight(cfg.Server, "/") {
		savedToken = ""
	}
	tok := text.FirstNonEmpty(opts.Token, os.Getenv("BASTION_TOKEN"), savedToken)
	out := strings.ToLower(text.FirstNonEmpty(opts.Output, "table"))
	return &apiClient{
		server: strings.TrimRight(srv, "/"),
		token:  tok,
		output: out,
		http:   &http.Client{Timeout: 30 * time.Second},
	}
}

// apiError preserves the structured error contract from the control plane so
// callers can branch on Code/StatusCode instead of matching message text.
type apiError struct {
	StatusCode int
	Status     string
	Code       string
	Message    string
	Hint       string
}

func (e *apiError) Error() string {
	if e.Code != "" && e.Message != "" {
		if e.Hint != "" {
			return fmt.Sprintf("%s (%s): %s | Hint: %s", e.Code, e.Status, e.Message, e.Hint)
		}
		return fmt.Sprintf("%s (%s): %s", e.Code, e.Status, e.Message)
	}
	return fmt.Sprintf("HTTP %d: %s", e.StatusCode, e.Message)
}

func (c *apiClient) do(ctx context.Context, method, path string, reqBody, dst any) ([]byte, error) {
	var bodyReader io.Reader
	if reqBody != nil {
		raw, err := json.Marshal(reqBody)
		if err != nil {
			return nil, err
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.server+path, bodyReader)
	if err != nil {
		return nil, err
	}
	for k, values := range c.headers {
		for _, v := range values {
			req.Header.Add(k, v)
		}
	}
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	// MCP Streamable HTTP requires clients to accept both response types.
	if strings.HasPrefix(path, "/mcp") {
		req.Header.Set("Accept", "application/json, text/event-stream")
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("request %s %s failed: %w", method, path, err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		return nil, decodeAPIError(resp, raw)
	}
	if dst != nil && len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, dst); err != nil {
			return raw, err
		}
	}
	return raw, nil
}

// decodeAPIError reads RFC 9457 problem members (code, detail, title,
// remediationHint) first, then the deprecated {"error": {...}} envelope, then an
// OAuth-style {"error": "invalid_grant"} string, and finally the raw body text.
// The message is never empty.
func decodeAPIError(resp *http.Response, raw []byte) *apiError {
	out := &apiError{StatusCode: resp.StatusCode, Status: resp.Status}
	var body struct {
		Code             string          `json:"code"`
		Detail           string          `json:"detail"`
		Title            string          `json:"title"`
		RemediationHint  string          `json:"remediationHint"`
		ErrorDescription string          `json:"error_description"`
		Error            json.RawMessage `json:"error"`
	}
	if json.Unmarshal(raw, &body) == nil {
		var legacy struct {
			Code            string `json:"code"`
			Message         string `json:"message"`
			RemediationHint string `json:"remediationHint"`
		}
		var oauth string
		if json.Unmarshal(body.Error, &legacy) != nil && json.Unmarshal(body.Error, &oauth) == nil {
			legacy.Code, legacy.Message = oauth, text.FirstNonEmpty(body.ErrorDescription, oauth)
		}
		out.Code = text.FirstNonEmpty(body.Code, legacy.Code)
		out.Message = text.FirstNonEmpty(body.Detail, legacy.Message, body.Title)
		out.Hint = text.FirstNonEmpty(body.RemediationHint, legacy.RemediationHint)
	}
	if out.Message == "" {
		out.Code, out.Hint = "", ""
		out.Message = text.FirstNonEmpty(strings.TrimSpace(string(raw)), resp.Status)
	}
	return out
}

func (c *apiClient) render(cmd *cobra.Command, jsonPayload any, tableFn func(*tabwriter.Writer)) error {
	out := cmd.OutOrStdout()
	switch c.output {
	case "json":
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(jsonPayload)
	case "yaml", "yml":
		// Normalize through JSON so YAML keys respect existing `json` struct tags cleanly.
		raw, err := json.Marshal(jsonPayload)
		if err != nil {
			return err
		}
		var norm any
		if err := json.Unmarshal(raw, &norm); err != nil {
			return err
		}
		enc := yaml.NewEncoder(out)
		enc.SetIndent(2)
		defer func() { _ = enc.Close() }()
		return enc.Encode(norm)
	}
	if tableFn == nil {
		// Payloads without a table layout (contracts, result sets) read best as JSON.
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(jsonPayload)
	}
	tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	tableFn(tw)
	return tw.Flush()
}

func readStructuredFile(path string, dst any) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) > 0 && (trimmed[0] == '{' || trimmed[0] == '[') {
		return json.Unmarshal(trimmed, dst)
	}
	var generic any
	if err := yaml.Unmarshal(raw, &generic); err != nil {
		return err
	}
	norm, err := json.Marshal(generic)
	if err != nil {
		return err
	}
	return json.Unmarshal(norm, dst)
}
