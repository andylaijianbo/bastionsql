package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/kernel/params"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"
)

type cliOpts struct {
	Server string
	Token  string
	Output string
}

type cliConfig struct {
	Server  string `json:"server"`
	Token   string `json:"token,omitempty"`
	Account string `json:"account,omitempty"`
}

type projectConfig struct {
	Version            string   `yaml:"version"`
	Project            string   `yaml:"project"`
	Server             string   `yaml:"server"`
	DefaultEnvironment string   `yaml:"defaultEnvironment"`
	Contracts          []string `yaml:"contracts"`
	Components         []string `yaml:"components"`
}

func loadProjectConfig() (projectConfig, string) {
	cwd, err := os.Getwd()
	if err != nil {
		return projectConfig{}, ""
	}
	dir := cwd
	for {
		cand := filepath.Join(dir, "bastionsql.yaml")
		if raw, rErr := os.ReadFile(cand); rErr == nil {
			var pc projectConfig
			if yaml.Unmarshal(raw, &pc) == nil {
				return pc, cand
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return projectConfig{}, ""
}

func defaultProjectEnv(fallback string) string {
	pc, _ := loadProjectConfig()
	return firstCLIValue(pc.DefaultEnvironment, fallback)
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

func loadCLIConfig() cliConfig {
	p, err := configFilePath()
	if err != nil {
		return cliConfig{}
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return cliConfig{}
	}
	var cfg cliConfig
	_ = json.Unmarshal(raw, &cfg)
	return cfg
}

func saveCLIConfig(cfg cliConfig) error {
	p, err := configFilePath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(p, raw, 0o600)
}

func firstCLIValue(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

type apiClient struct {
	server string
	token  string
	output string
	http   *http.Client
}

func newAPIClient(opts *cliOpts) *apiClient {
	cfg := loadCLIConfig()
	proj, _ := loadProjectConfig()
	srv := firstCLIValue(opts.Server, os.Getenv("BASTION_SERVER"), cfg.Server, proj.Server, "http://127.0.0.1:4174")
	tok := firstCLIValue(opts.Token, os.Getenv("BASTION_TOKEN"), cfg.Token)
	out := strings.ToLower(firstCLIValue(opts.Output, "table"))
	return &apiClient{
		server: strings.TrimRight(srv, "/"),
		token:  tok,
		output: out,
		http:   &http.Client{Timeout: 30 * time.Second},
	}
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
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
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
		var errEnv struct {
			Error struct {
				Code            string `json:"code"`
				Message         string `json:"message"`
				RemediationHint string `json:"remediationHint"`
			} `json:"error"`
		}
		if json.Unmarshal(raw, &errEnv) == nil && errEnv.Error.Message != "" {
			if errEnv.Error.RemediationHint != "" {
				return nil, fmt.Errorf("%s (%s): %s | Hint: %s", errEnv.Error.Code, resp.Status, errEnv.Error.Message, errEnv.Error.RemediationHint)
			}
			return nil, fmt.Errorf("%s (%s): %s", errEnv.Error.Code, resp.Status, errEnv.Error.Message)
		}
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if dst != nil && len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, dst); err != nil {
			return raw, err
		}
	}
	return raw, nil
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

func parseCommaList(s string) []string {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	parts := strings.Split(s, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if t := strings.TrimSpace(p); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func addPlatformCmds(root *cobra.Command, opts *cliOpts, assets AssetsBundle) {
	root.AddCommand(
		newVersionCmd(opts, assets),
		newInitCmd(),
		newLoginCmd(opts),
		newLogoutCmd(),
		newWhoamiCmd(opts),
		newDoctorCmd(opts),
		newDatasourceCmd(opts),
		newAPICmd(opts),
		newCatalogCmd(opts),
		newComponentCmd(opts),
		newReviewCmd(opts),
		newUserCmd(opts),
		newRoleCmd(opts),
		newConsumerCmd(opts),
		newWebhookCmd(opts),
		newTicketCmd(opts),
		newSnapshotCmd(opts),
	)
}

func newVersionCmd(opts *cliOpts, assets AssetsBundle) *cobra.Command {
	return &cobra.Command{
		Use:   "version",
		Short: "Print BastionSQL build version, commit, and Go runtime info",
		RunE: func(cmd *cobra.Command, _ []string) error {
			info := map[string]string{
				"version":   firstCLIValue(assets.Version, "dev"),
				"commit":    firstCLIValue(assets.Commit, "none"),
				"buildDate": firstCLIValue(assets.BuildDate, "unknown"),
				"goVersion": runtime.Version(),
				"platform":  runtime.GOOS + "/" + runtime.GOARCH,
			}
			c := newAPIClient(opts)
			return c.render(cmd, info, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "BastionSQL %s (commit=%s, built=%s, %s, %s)\n",
					info["version"], info["commit"], info["buildDate"], info["goVersion"], info["platform"])
			})
		},
	}
}

func newInitCmd() *cobra.Command {
	var force bool
	var projName string
	cmd := &cobra.Command{
		Use:   "init [directory]",
		Short: "Scaffold a declarative GitOps BastionSQL API & component repository",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			dir := "."
			if len(args) == 1 && strings.TrimSpace(args[0]) != "" {
				dir = strings.TrimSpace(args[0])
			}
			absDir, err := filepath.Abs(dir)
			if err != nil {
				return err
			}
			if projName == "" {
				projName = filepath.Base(absDir)
			}
			files := map[string]string{
				"bastionsql.yaml": fmt.Sprintf("version: bastionsql/v1\nproject: %s\ndefaultEnvironment: prod\ncontracts:\n  - apis/*.yaml\ncomponents:\n  - components/*.yaml\n", projName),
				filepath.Join("apis", "orders.yaml"): `api:
  id: commerce-orders
  name: Commerce Orders Query
  description: Governed order lookup with masked customer email and keyset pagination.
  kind: sql-read
  toolset: commerce
  method: GET
  path: /commerce/orders
  dataSource: demo-commerce
  limits:
    timeoutMs: 3000
    maxRows: 50
  pagination:
    mode: keyset
    defaultPageSize: 10
    maxPageSize: 50
    orderBy:
      - column: id
        direction: ASC
sql: SELECT id, order_no, customer_email, status, total_cents, region FROM orders WHERE (:status = '' OR status = :status)
params:
  - name: status
    type: STRING
    source: QUERY
    required: false
    default: ""
fields:
  - name: id
    type: INTEGER
    permission: Allowed
  - name: order_no
    type: TEXT
    permission: Allowed
  - name: customer_email
    type: TEXT
    permission: Masked
    mask: email
    sensitive: true
  - name: status
    type: TEXT
    permission: Allowed
  - name: total_cents
    type: INTEGER
    permission: Allowed
  - name: region
    type: TEXT
    permission: Allowed
`,
				filepath.Join("components", "mask-pii.yaml"): `id: comp_mask_pii_starter
kind: mask_profile
name: Starter PII Mask Profile
description: Masks customer email and phone numbers across governed read APIs.
spec:
  fields:
    - name: customer_email
      type: TEXT
      permission: Masked
      mask: email
      sensitive: true
    - name: phone
      type: TEXT
      permission: Masked
      mask: phone
      sensitive: true
`,
				filepath.Join("components", "guardrail-read.yaml"): `id: comp_guard_read_starter
kind: guardrail_profile
name: Starter Read Guardrail
description: Caps query timeout and row limits for AI consumers.
spec:
  limits:
    timeoutMs: 3000
    maxRows: 50
  pagination:
    mode: keyset
    defaultPageSize: 10
    maxPageSize: 50
    orderBy:
      - column: id
        direction: ASC
`,
				filepath.Join(".github", "workflows", "bastionsql-lint.yml"): `name: BastionSQL Contract Lint
on:
  pull_request:
    paths:
      - "apis/**"
      - "components/**"
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Lint SQL contracts
        run: |
          for f in apis/*.yaml apis/*.json; do
            [ -e "$f" ] && bastionsql api lint "$f" --dialect sqlite
          done
`,
			}
			var written []string
			for rel, content := range files {
				target := filepath.Join(absDir, rel)
				if !force {
					if _, err := os.Stat(target); err == nil {
						return fmt.Errorf("file %s already exists (pass --force to overwrite)", target)
					}
				}
				if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
					return err
				}
				if err := os.WriteFile(target, []byte(content), 0o644); err != nil {
					return err
				}
				written = append(written, rel)
			}
			sort.Strings(written)
			for _, w := range written {
				fmt.Fprintf(cmd.OutOrStdout(), "Created %s\n", filepath.ToSlash(w))
			}
			fmt.Fprintf(cmd.OutOrStdout(), "Initialized BastionSQL GitOps workspace in %s\nNext: bastionsql api lint %s\n", absDir, filepath.ToSlash(filepath.Join(dir, "apis", "orders.yaml")))
			return nil
		},
	}
	cmd.Flags().BoolVar(&force, "force", false, "Overwrite existing files if present")
	cmd.Flags().StringVar(&projName, "name", "", "Project name written to bastionsql.yaml")
	return cmd
}

func newLoginCmd(opts *cliOpts) *cobra.Command {
	var pollInterval time.Duration
	cmd := &cobra.Command{
		Use:   "login",
		Short: "Authenticate the CLI via author token or browser Device Flow",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			if tok := firstCLIValue(opts.Token, os.Getenv("BASTION_TOKEN")); tok != "" {
				c.token = tok
				var who struct {
					Account struct {
						ID    string   `json:"id"`
						Name  string   `json:"name"`
						Roles []string `json:"roles"`
					} `json:"account"`
				}
				if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/whoami", nil, &who); err != nil {
					return err
				}
				if err := saveCLIConfig(cliConfig{Server: c.server, Token: tok, Account: who.Account.ID}); err != nil {
					return err
				}
				return c.render(cmd, map[string]any{"server": c.server, "account": who.Account}, func(w *tabwriter.Writer) {
					fmt.Fprintf(w, "Signed in as %s (%s) on %s\n", who.Account.ID, strings.Join(who.Account.Roles, ","), c.server)
				})
			}

			var start struct {
				DeviceCode      string `json:"deviceCode"`
				UserCode        string `json:"userCode"`
				VerificationURI string `json:"verificationUri"`
				ExpiresIn       int    `json:"expiresInSeconds"`
				Interval        int    `json:"intervalSeconds"`
			}
			if _, err := c.do(cmd.Context(), http.MethodPost, "/auth/device/start", nil, &start); err != nil {
				return err
			}
			verifyURL := c.server + start.VerificationURI + "?code=" + url.QueryEscape(start.UserCode)
			fmt.Fprintf(cmd.OutOrStdout(), "Open %s in your browser and confirm code: %s\n", verifyURL, start.UserCode)
			waitStep := pollInterval
			if waitStep <= 0 {
				sec := max(start.Interval, 2)
				waitStep = time.Duration(sec) * time.Second
			}
			deadline := time.Now().Add(time.Duration(max(start.ExpiresIn, 60)) * time.Second)
			for time.Now().Before(deadline) {
				select {
				case <-cmd.Context().Done():
					return cmd.Context().Err()
				case <-time.After(waitStep):
				}
				var poll struct {
					Status string `json:"status"`
					Token  string `json:"token"`
				}
				if _, err := c.do(cmd.Context(), http.MethodPost, "/auth/device/token", map[string]string{"deviceCode": start.DeviceCode}, &poll); err != nil {
					return err
				}
				if poll.Status == "denied" {
					return errors.New("device authorization request was denied")
				}
				if poll.Status == "approved" && poll.Token != "" {
					c.token = poll.Token
					var who struct {
						Account struct {
							ID   string `json:"id"`
							Name string `json:"name"`
						} `json:"account"`
					}
					_, _ = c.do(cmd.Context(), http.MethodGet, "/api/v1/whoami", nil, &who)
					if err := saveCLIConfig(cliConfig{Server: c.server, Token: poll.Token, Account: who.Account.ID}); err != nil {
						return err
					}
					return c.render(cmd, map[string]any{"server": c.server, "account": who.Account, "status": "approved"}, func(w *tabwriter.Writer) {
						fmt.Fprintf(w, "Device authorized. Signed in as %s on %s\n", who.Account.ID, c.server)
					})
				}
			}
			return errors.New("device authorization timed out")
		},
	}
	cmd.Flags().DurationVar(&pollInterval, "poll-interval", 0, "Override Device Flow polling interval")
	return cmd
}

func newLogoutCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "logout",
		Short: "Clear saved CLI credentials",
		RunE: func(cmd *cobra.Command, args []string) error {
			cfg := loadCLIConfig()
			cfg.Token = ""
			cfg.Account = ""
			if err := saveCLIConfig(cfg); err != nil {
				return err
			}
			fmt.Fprintln(cmd.OutOrStdout(), "Cleared saved BastionSQL CLI credentials.")
			return nil
		},
	}
}

func newWhoamiCmd(opts *cliOpts) *cobra.Command {
	return &cobra.Command{
		Use:   "whoami",
		Short: "Show current authenticated account identity and roles",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				Account struct {
					store.AccountRecord
					Permissions []string `json:"permissions,omitempty"`
				} `json:"account"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/whoami", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, map[string]any{"server": c.server, "account": res.Account}, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "ID\tNAME\tROLES\tPERMISSIONS\tTEAM\tDEPARTMENT\tREGION\tSTATUS\tSERVER")
				perms := "-"
				if len(res.Account.Permissions) > 0 {
					perms = strings.Join(res.Account.Permissions, ",")
				}
				fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n",
					res.Account.ID, res.Account.Name, strings.Join(res.Account.Roles, ","), perms,
					res.Account.Team, res.Account.Department, res.Account.Region, res.Account.Status, c.server)
			})
		},
	}
}

func newAPICmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "api", Short: "Author, lint, debug, propose, and rollback API contracts"}

	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List governed API contracts",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				Items []struct {
					ID              string                 `json:"id"`
					Name            string                 `json:"name"`
					Environment     string                 `json:"environment"`
					ActiveReleaseNo int                    `json:"activeReleaseNo"`
					Definition      contract.APIDefinition `json:"definition"`
				} `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/apis", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "ID\tMETHOD\tPATH\tTOOLSET\tENV\tRELEASE\tNAME")
				for _, it := range res.Items {
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\tv%d\t%s\n",
						it.ID, it.Definition.API.Method, it.Definition.API.Path, it.Definition.API.Toolset, it.Environment, it.ActiveReleaseNo, it.Name)
				}
			})
		},
	}

	getCmd := &cobra.Command{
		Use:   "get <api-id>",
		Short: "Get API contract details, lock state, releases, and candidates",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				API      store.APIRecord       `json:"api"`
				Lock     *store.EditLockRecord `json:"lock"`
				Releases []store.ReleaseRecord `json:"releases"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/apis/"+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				lockHolder := "unlocked"
				if res.Lock != nil {
					lockHolder = res.Lock.HolderID
				}
				fmt.Fprintf(w, "API: %s (%s) active=v%d lock=%s\n", res.API.ID, res.API.Name, res.API.ActiveReleaseNo, lockHolder)
				fmt.Fprintln(w, "RELEASE\tENV\tHASH\tCREATED_BY")
				for _, rel := range res.Releases {
					shortHash := rel.DefinitionHash
					if len(shortHash) > 12 {
						shortHash = shortHash[:12]
					}
					fmt.Fprintf(w, "v%d\t%s\t%s\t%s\n", rel.ReleaseNo, rel.Environment, shortHash, rel.CreatedBy)
				}
			})
		},
	}

	var lintDialect string
	lintCmd := &cobra.Command{
		Use:   "lint <contract-file>",
		Short: "Offline lint a JSON/YAML API contract and AST-validate its SQL",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			def, err := loadAPIDefinitionFile(args[0])
			if err != nil {
				return err
			}
			ir, err := contract.CompileCapabilityIR(def.API.ID, def)
			if err != nil {
				return fmt.Errorf("contract compile failed: %w", err)
			}
			var analysis sqlast.Analysis
			if def.API.Kind != contract.KindHTTPUpstream {
				az, err := sqlast.NewAnalyzer(64, 2)
				if err != nil {
					return err
				}
				if def.API.Kind == contract.KindSQLWrite {
					analysis, err = az.ValidateSingleWrite(def.SQL, lintDialect)
				} else {
					analysis, err = az.ValidateReadOnly(def.SQL, lintDialect)
				}
				if err != nil {
					return fmt.Errorf("SQL AST lint failed (%s): %w", lintDialect, err)
				}
			}
			c := newAPIClient(opts)
			payload := map[string]any{"valid": true, "dialect": lintDialect, "capability": ir, "analysis": analysis}
			return c.render(cmd, payload, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "LINT PASS: %s (%s %s) dialect=%s tables=%s\n",
					ir.APIID, ir.Method, ir.Path, lintDialect, strings.Join(analysis.Tables, ","))
			})
		},
	}
	lintCmd.Flags().StringVar(&lintDialect, "dialect", "sqlite", "SQL dialect for AST check (sqlite|postgresql|mysql)")

	var applyFile string
	var keepLock bool
	applyCmd := &cobra.Command{
		Use:   "apply",
		Short: "Acquire edit lock, save API draft from JSON/YAML, and release lock",
		RunE: func(cmd *cobra.Command, args []string) error {
			if applyFile == "" {
				return errors.New("--file (-f) is required")
			}
			def, err := loadAPIDefinitionFile(applyFile)
			if err != nil {
				return err
			}
			if def.API.ID == "" {
				return errors.New("contract file must specify api.id")
			}
			c := newAPIClient(opts)
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/apis/"+url.PathEscape(def.API.ID)+"/lock", struct{}{}, nil); err != nil {
				return fmt.Errorf("acquire lock: %w", err)
			}
			if !keepLock {
				defer func() {
					_, _ = c.do(context.Background(), http.MethodDelete, "/api/v1/apis/"+url.PathEscape(def.API.ID)+"/lock", nil, nil)
				}()
			}
			var saved map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/apis", map[string]any{"id": def.API.ID, "definition": def}, &saved); err != nil {
				return err
			}
			return c.render(cmd, saved, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved draft for %s (%s %s)\n", def.API.ID, def.API.Method, def.API.Path)
			})
		},
	}
	applyCmd.Flags().StringVarP(&applyFile, "file", "f", "", "API contract JSON or YAML file")
	applyCmd.Flags().BoolVar(&keepLock, "keep-lock", false, "Retain edit lock after saving draft")

	var dbgEnv, dbgParams, dbgFields string
	var dbgMaxRows int
	debugCmd := &cobra.Command{
		Use:   "debug <api-id>",
		Short: "Execute a governed Debug Run against an API",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			paramMap := map[string]any{}
			if strings.TrimSpace(dbgParams) != "" {
				if err := json.Unmarshal([]byte(dbgParams), &paramMap); err != nil {
					return fmt.Errorf("invalid --params JSON: %w", err)
				}
			}
			req := map[string]any{
				"environment": dbgEnv,
				"params":      paramMap,
				"fields":      parseCommaList(dbgFields),
				"maxRows":     dbgMaxRows,
			}
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/apis/"+url.PathEscape(args[0])+"/debug-run", req, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Debug Run %s (%s) rowCount=%v durationMs=%v\n", args[0], dbgEnv, res["rowCount"], res["durationMs"])
			})
		},
	}
	debugCmd.Flags().StringVar(&dbgEnv, "env", "dev", "Target environment (dev|test|prod)")
	debugCmd.Flags().StringVar(&dbgParams, "params", "{}", "JSON object of request parameters")
	debugCmd.Flags().StringVar(&dbgFields, "fields", "", "Comma-separated projected field list")
	debugCmd.Flags().IntVar(&dbgMaxRows, "max-rows", 20, "Row limit override for debug preview")

	var proposeFile, proposeEnv string
	proposeCmd := &cobra.Command{
		Use:   "propose <api-id>",
		Short: "Propose a release candidate into the human approval queue",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			apiID := args[0]
			c := newAPIClient(opts)
			var def contract.APIDefinition
			if proposeFile != "" {
				var err error
				def, err = loadAPIDefinitionFile(proposeFile)
				if err != nil {
					return err
				}
			} else {
				var info struct {
					Releases []store.ReleaseRecord `json:"releases"`
				}
				if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/apis/"+url.PathEscape(apiID), nil, &info); err != nil {
					return err
				}
				if len(info.Releases) == 0 {
					return fmt.Errorf("API %s has no release to clone; supply --file", apiID)
				}
				var picked *store.ReleaseRecord
				for i := range info.Releases {
					rel := &info.Releases[i]
					if rel.Environment != proposeEnv {
						continue
					}
					if picked == nil || rel.ReleaseNo > picked.ReleaseNo {
						picked = rel
					}
				}
				if picked == nil {
					for i := range info.Releases {
						rel := &info.Releases[i]
						if picked == nil || rel.ReleaseNo > picked.ReleaseNo {
							picked = rel
						}
					}
				}
				if picked == nil {
					return fmt.Errorf("API %s has no release to clone; supply --file", apiID)
				}
				if err := json.Unmarshal(picked.DefinitionJSON, &def); err != nil {
					return err
				}
			}
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/candidates", map[string]any{"apiId": apiID, "environment": proposeEnv, "definition": def}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				cand, _ := res["candidate"].(map[string]any)
				fmt.Fprintf(w, "Proposed candidate %v for %s (%s) state=%v\n", cand["id"], apiID, proposeEnv, cand["state"])
			})
		},
	}
	proposeCmd.Flags().StringVarP(&proposeFile, "file", "f", "", "Optional contract JSON/YAML file")
	proposeCmd.Flags().StringVar(&proposeEnv, "env", defaultProjectEnv("prod"), "Target environment")

	var rbVersion int
	var rbEnv string
	rollbackCmd := &cobra.Command{
		Use:   "rollback <api-id>",
		Short: "Rollback an API environment to a previous release number",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if rbVersion <= 0 {
				return errors.New("--version must be > 0")
			}
			c := newAPIClient(opts)
			var res store.ReleaseRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/apis/"+url.PathEscape(args[0])+"/rollback", map[string]any{"targetVersion": rbVersion, "environment": rbEnv}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Rolled back %s (%s) to release v%d\n", res.APIID, res.Environment, res.ReleaseNo)
			})
		},
	}
	rollbackCmd.Flags().IntVar(&rbVersion, "version", 0, "Target release number")
	rollbackCmd.Flags().StringVar(&rbEnv, "env", "prod", "Target environment")

	var diffFile, diffEnv string
	var diffExitCode bool
	diffCmd := &cobra.Command{
		Use:   "diff",
		Short: "Detect drift between local YAML/JSON contracts and the live Control Plane",
		RunE: func(cmd *cobra.Command, _ []string) error {
			if strings.TrimSpace(diffFile) == "" {
				return errors.New("--file (-f) is required")
			}
			files, err := collectContractFiles(diffFile)
			if err != nil {
				return err
			}
			c := newAPIClient(opts)
			type diffRow struct {
				File    string   `json:"file"`
				APIID   string   `json:"apiId"`
				Status  string   `json:"status"`
				Changes []string `json:"changes,omitempty"`
			}
			var rows []diffRow
			driftCount := 0
			for _, f := range files {
				def, err := loadAPIDefinitionFile(f)
				if err != nil {
					return fmt.Errorf("%s: %w", f, err)
				}
				if def.API.ID == "" {
					return fmt.Errorf("%s: api.id is required", f)
				}
				var info struct {
					Releases []store.ReleaseRecord `json:"releases"`
				}
				_, apiErr := c.do(cmd.Context(), http.MethodGet, "/api/v1/apis/"+url.PathEscape(def.API.ID), nil, &info)
				if apiErr != nil {
					if strings.Contains(apiErr.Error(), "BASTION_NOT_FOUND") || strings.Contains(apiErr.Error(), "HTTP 404") {
						rows = append(rows, diffRow{File: f, APIID: def.API.ID, Status: "NEW", Changes: []string{"api_missing"}})
						driftCount++
						continue
					}
					return apiErr
				}
				var activeRel *store.ReleaseRecord
				for i := range info.Releases {
					r := &info.Releases[i]
					if diffEnv != "" && r.Environment != diffEnv {
						continue
					}
					if activeRel == nil || r.ReleaseNo > activeRel.ReleaseNo {
						activeRel = r
					}
				}
				if activeRel == nil {
					rows = append(rows, diffRow{File: f, APIID: def.API.ID, Status: "NEW", Changes: []string{"no_release_in_" + diffEnv}})
					driftCount++
					continue
				}
				var liveDef contract.APIDefinition
				if err := json.Unmarshal(activeRel.DefinitionJSON, &liveDef); err != nil {
					return err
				}
				changes := computeContractDiff(def, liveDef)
				if len(changes) == 0 {
					rows = append(rows, diffRow{File: f, APIID: def.API.ID, Status: "UNCHANGED"})
				} else {
					rows = append(rows, diffRow{File: f, APIID: def.API.ID, Status: "CHANGED", Changes: changes})
					driftCount++
				}
			}
			if err := c.render(cmd, map[string]any{"environment": diffEnv, "driftCount": driftCount, "items": rows}, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "API_ID\tSTATUS\tCHANGES\tFILE")
				for _, r := range rows {
					chg := "-"
					if len(r.Changes) > 0 {
						chg = strings.Join(r.Changes, ",")
					}
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\n", r.APIID, r.Status, chg, filepath.ToSlash(r.File))
				}
			}); err != nil {
				return err
			}
			if diffExitCode && driftCount > 0 {
				return fmt.Errorf("detected contract drift in %d API(s)", driftCount)
			}
			return nil
		},
	}
	diffCmd.Flags().StringVarP(&diffFile, "file", "f", "", "API contract file or directory")
	diffCmd.Flags().StringVar(&diffEnv, "env", defaultProjectEnv("prod"), "Target environment")
	diffCmd.Flags().BoolVar(&diffExitCode, "exit-code", false, "Exit non-zero when contract drift is detected")

	cacheCmd := &cobra.Command{Use: "cache", Short: "Manage per-API response cache"}
	cachePurgeCmd := &cobra.Command{
		Use:   "purge <api-id>",
		Short: "Purge cached responses for an API",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				APIID  string `json:"apiId"`
				Purged int    `json:"purged"`
			}
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/apis/"+url.PathEscape(args[0])+"/cache/purge", map[string]any{}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Purged %d cached response entries for %s\n", res.Purged, res.APIID)
			})
		},
	}
	cacheCmd.AddCommand(cachePurgeCmd)

	cmd.AddCommand(lsCmd, getCmd, lintCmd, diffCmd, applyCmd, debugCmd, proposeCmd, rollbackCmd, cacheCmd)
	return cmd
}

func loadAPIDefinitionFile(path string) (contract.APIDefinition, error) {
	var rawMap map[string]json.RawMessage
	if err := readStructuredFile(path, &rawMap); err != nil {
		return contract.APIDefinition{}, err
	}
	if defRaw, ok := rawMap["definition"]; ok && len(defRaw) > 0 {
		var def contract.APIDefinition
		err := json.Unmarshal(defRaw, &def)
		return def, err
	}
	var def contract.APIDefinition
	err := readStructuredFile(path, &def)
	return def, err
}

func collectContractFiles(target string) ([]string, error) {
	st, err := os.Stat(target)
	if err != nil {
		return nil, err
	}
	if !st.IsDir() {
		return []string{target}, nil
	}
	entries, err := os.ReadDir(target)
	if err != nil {
		return nil, err
	}
	var files []string
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		ext := strings.ToLower(filepath.Ext(ent.Name()))
		if ext == ".yaml" || ext == ".yml" || ext == ".json" {
			files = append(files, filepath.Join(target, ent.Name()))
		}
	}
	sort.Strings(files)
	if len(files) == 0 {
		return nil, fmt.Errorf("no .yaml/.yml/.json contract files found in %s", target)
	}
	return files, nil
}

func normalizeParamsForDiff(ps []params.ParamDef) []map[string]any {
	out := make([]map[string]any, len(ps))
	for i, p := range ps {
		src := strings.ToUpper(strings.TrimSpace(p.Source))
		if src == "" {
			src = "QUERY"
		}
		out[i] = map[string]any{
			"name": p.Name, "type": strings.ToUpper(p.Type), "source": src,
			"required": p.Required, "default": p.Default, "pattern": p.Pattern, "enum": p.Enum,
		}
	}
	return out
}

func computeContractDiff(local, live contract.APIDefinition) []string {
	var changes []string
	if strings.TrimSpace(local.SQL) != strings.TrimSpace(live.SQL) {
		changes = append(changes, "sql")
	}
	if local.API.Kind != live.API.Kind || !strings.EqualFold(local.API.Method, live.API.Method) ||
		strings.TrimRight(local.API.Path, "/") != strings.TrimRight(live.API.Path, "/") ||
		local.API.Toolset != live.API.Toolset || local.API.DataSource != live.API.DataSource {
		changes = append(changes, "meta")
	}
	if !reflect.DeepEqual(normalizeParamsForDiff(local.Params), normalizeParamsForDiff(live.Params)) {
		changes = append(changes, "params")
	}
	if !reflect.DeepEqual(local.Fields, live.Fields) {
		changes = append(changes, "fields")
	}
	if !reflect.DeepEqual(local.API.Limits, live.API.Limits) {
		changes = append(changes, "limits")
	}
	if !reflect.DeepEqual(local.API.Pagination, live.API.Pagination) {
		changes = append(changes, "pagination")
	}
	if !reflect.DeepEqual(local.API.Agentic, live.API.Agentic) {
		changes = append(changes, "agentic")
	}
	return changes
}

func newCatalogCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "catalog", Short: "Discover published APIs, export OpenAPI 3.1, and request access"}

	var lsEnv string
	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List published APIs in the developer catalog",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			type catalogItem struct {
				ID              string                 `json:"id"`
				Name            string                 `json:"name"`
				Environment     string                 `json:"environment"`
				ActiveReleaseNo int                    `json:"activeReleaseNo"`
				Definition      contract.APIDefinition `json:"definition"`
			}
			var res struct {
				Items []catalogItem `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/apis", nil, &res); err != nil {
				return err
			}
			filtered := make([]catalogItem, 0, len(res.Items))
			for _, it := range res.Items {
				if it.ActiveReleaseNo == 0 {
					continue
				}
				if lsEnv != "" && it.Environment != "" && it.Environment != lsEnv {
					continue
				}
				filtered = append(filtered, it)
			}
			return c.render(cmd, map[string]any{"items": filtered}, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "API_ID\tMETHOD\tPATH\tTOOLSET\tENV\tRELEASE\tOBO")
				for _, it := range filtered {
					obo := "false"
					if it.Definition.API.Agentic != nil && it.Definition.API.Agentic.OBOEnabled {
						obo = "true"
					}
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\tv%d\t%s\n",
						it.ID, it.Definition.API.Method, it.Definition.API.Path, it.Definition.API.Toolset, it.Environment, it.ActiveReleaseNo, obo)
				}
			})
		},
	}
	lsCmd.Flags().StringVar(&lsEnv, "env", "", "Filter by environment (dev|test|prod)")

	var oaAPI, oaEnv string
	openAPICmd := &cobra.Command{
		Use:   "openapi",
		Short: "Fetch live OpenAPI 3.1 specification from the catalog",
		RunE: func(cmd *cobra.Command, args []string) error {
			q := url.Values{}
			if oaAPI != "" {
				q.Set("apiId", oaAPI)
			}
			if oaEnv != "" {
				q.Set("env", oaEnv)
			}
			path := "/api/v1/catalog/openapi"
			if enc := q.Encode(); enc != "" {
				path += "?" + enc
			}
			c := newAPIClient(opts)
			raw, err := c.do(cmd.Context(), http.MethodGet, path, nil, nil)
			if err != nil {
				return err
			}
			var buf bytes.Buffer
			if json.Indent(&buf, raw, "", "  ") == nil {
				_, _ = buf.WriteTo(cmd.OutOrStdout())
				fmt.Fprintln(cmd.OutOrStdout())
				return nil
			}
			_, err = cmd.OutOrStdout().Write(raw)
			return err
		},
	}
	openAPICmd.Flags().StringVar(&oaAPI, "api", "", "Single API ID filter")
	openAPICmd.Flags().StringVar(&oaEnv, "env", "prod", "Target environment")

	var reqCons, reqAPI, reqEnv, reqFields, reqReason string
	var reqRate int
	reqCmd := &cobra.Command{
		Use:   "request-access",
		Short: "Submit a consumer access binding request for human review",
		RunE: func(cmd *cobra.Command, args []string) error {
			if reqCons == "" || reqAPI == "" {
				return errors.New("--consumer and --api are required")
			}
			c := newAPIClient(opts)
			var res store.AccessRequestRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/access-requests", map[string]any{
				"consumerId":      reqCons,
				"apiId":           reqAPI,
				"environment":     reqEnv,
				"requestedFields": parseCommaList(reqFields),
				"rateLimitPerMin": reqRate,
				"reason":          reqReason,
			}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Submitted access request %s (%s -> %s/%s) state=%s\n", res.ID, res.ConsumerID, res.APIID, res.Environment, res.State)
			})
		},
	}
	reqCmd.Flags().StringVar(&reqCons, "consumer", "", "Consumer ID")
	reqCmd.Flags().StringVar(&reqAPI, "api", "", "API ID")
	reqCmd.Flags().StringVar(&reqEnv, "env", "prod", "Target environment")
	reqCmd.Flags().StringVar(&reqFields, "fields", "", "Comma-separated allowed field names")
	reqCmd.Flags().IntVar(&reqRate, "rate", 60, "Requested rate limit per minute")
	reqCmd.Flags().StringVar(&reqReason, "reason", "", "Business justification")

	cmd.AddCommand(lsCmd, openAPICmd, reqCmd)
	return cmd
}

func newComponentCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "component", Short: "Manage reusable parameter, masking, row-scope, and guardrail components"}

	var lsKind string
	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List reusable API components",
		RunE: func(cmd *cobra.Command, args []string) error {
			path := "/api/v1/components"
			if lsKind != "" {
				path += "?kind=" + url.QueryEscape(lsKind)
			}
			c := newAPIClient(opts)
			var res struct {
				Items []store.ComponentRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, path, nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "ID\tKIND\tNAME\tCREATED_BY")
				for _, it := range res.Items {
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\n", it.ID, it.Kind, it.Name, it.CreatedBy)
				}
			})
		},
	}
	lsCmd.Flags().StringVar(&lsKind, "kind", "", "Filter by kind (param_schema|mask_profile|row_scope|guardrail_profile)")

	var applyFile string
	applyCmd := &cobra.Command{
		Use:   "apply",
		Short: "Create or update a reusable API component from a JSON/YAML file",
		RunE: func(cmd *cobra.Command, args []string) error {
			if applyFile == "" {
				return errors.New("--file (-f) is required")
			}
			var body struct {
				ID          string          `json:"id"`
				Kind        string          `json:"kind"`
				Name        string          `json:"name"`
				Description string          `json:"description"`
				Spec        json.RawMessage `json:"spec"`
			}
			if err := readStructuredFile(applyFile, &body); err != nil {
				return err
			}
			c := newAPIClient(opts)
			var res store.ComponentRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/components", body, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved component %s (%s) %s\n", res.ID, res.Kind, res.Name)
			})
		},
	}
	applyCmd.Flags().StringVarP(&applyFile, "file", "f", "", "Component JSON or YAML file")

	delCmd := &cobra.Command{
		Use:   "delete <component-id>",
		Short: "Delete a reusable API component",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodDelete, "/api/v1/components/"+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Deleted component %s\n", args[0])
			})
		},
	}

	cmd.AddCommand(lsCmd, applyCmd, delCmd)
	return cmd
}

func newReviewCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "review", Short: "Inspect and decide human governance release and access queues"}

	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List release candidates and pending consumer access requests",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var cands struct {
				Items []store.CandidateRecord `json:"items"`
			}
			var reqs struct {
				Items []store.AccessRequestRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/candidates", nil, &cands); err != nil {
				return err
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/access-requests?state=PENDING", nil, &reqs); err != nil {
				return err
			}
			return c.render(cmd, map[string]any{"candidates": cands.Items, "accessRequests": reqs.Items}, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "CANDIDATE_ID\tAPI_ID\tENV\tSTATE\tPROPOSED_BY")
				for _, cd := range cands.Items {
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\n", cd.ID, cd.APIID, cd.Environment, cd.State, cd.ProposedBy)
				}
				fmt.Fprintln(w, "REQUEST_ID\tCONSUMER\tAPI_ID\tENV\tRATE\tREQUESTED_BY")
				for _, rq := range reqs.Items {
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%d/m\t%s\n", rq.ID, rq.ConsumerID, rq.APIID, rq.Environment, rq.RateLimitPerMin, rq.RequestedBy)
				}
			})
		},
	}

	var candComment string
	approveCmd := &cobra.Command{
		Use:   "approve <candidate-id>",
		Short: "Approve a release candidate",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.CandidateRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/candidates/"+url.PathEscape(args[0])+"/approve", map[string]string{"comment": candComment}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Candidate %s state=%s\n", res.ID, res.State)
			})
		},
	}
	approveCmd.Flags().StringVar(&candComment, "comment", "", "Review comment")

	var rejectComment string
	rejectCandCmd := &cobra.Command{
		Use:   "reject <candidate-id>",
		Short: "Request changes on (reject) a release candidate",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.CandidateRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/candidates/"+url.PathEscape(args[0])+"/reject", map[string]string{"comment": rejectComment}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Candidate %s state=%s\n", res.ID, res.State)
			})
		},
	}
	rejectCandCmd.Flags().StringVar(&rejectComment, "comment", "", "Rejection reason / requested changes")

	acceptanceCmd := &cobra.Command{
		Use:   "acceptance <candidate-id>",
		Short: "Run candidate acceptance tests against the candidate definition",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/candidates/"+url.PathEscape(args[0])+"/acceptance", map[string]any{}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				cand, _ := res["candidate"].(map[string]any)
				acc, _ := res["acceptance"].(map[string]any)
				fmt.Fprintf(w, "Candidate %s state=%v acceptance=%v\n", args[0], cand["state"], acc["passed"])
			})
		},
	}

	activateCmd := &cobra.Command{
		Use:   "activate <candidate-id>",
		Short: "Activate an approved release candidate",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.ReleaseRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/candidates/"+url.PathEscape(args[0])+"/activate", struct{}{}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Activated %s (%s) release v%d\n", res.APIID, res.Environment, res.ReleaseNo)
			})
		},
	}

	var accComment string
	approveAccCmd := &cobra.Command{
		Use:   "approve-access <request-id>",
		Short: "Approve a pending consumer access request",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/access-requests/"+url.PathEscape(args[0])+"/approve", map[string]string{"comment": accComment}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Approved access request %s\n", args[0])
			})
		},
	}
	approveAccCmd.Flags().StringVar(&accComment, "comment", "", "Review comment")

	var rejComment string
	rejectAccCmd := &cobra.Command{
		Use:   "reject-access <request-id>",
		Short: "Reject a pending consumer access request",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/access-requests/"+url.PathEscape(args[0])+"/reject", map[string]string{"comment": rejComment}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Rejected access request %s\n", args[0])
			})
		},
	}
	rejectAccCmd.Flags().StringVar(&rejComment, "comment", "", "Rejection reason")

	cmd.AddCommand(lsCmd, acceptanceCmd, approveCmd, rejectCandCmd, activateCmd, approveAccCmd, rejectAccCmd)
	return cmd
}

func newUserCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "user", Short: "Manage human/service accounts and personal author tokens"}

	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List all user accounts",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				Items []store.AccountRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/accounts", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "ID\tNAME\tKIND\tROLES\tDEPT\tREGION\tSTATUS")
				for _, a := range res.Items {
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\t%s\n",
						a.ID, a.Name, a.Kind, strings.Join(a.Roles, ","), a.Department, a.Region, a.Status)
				}
			})
		},
	}

	var id, name, kind, roles, team, dept, region, password string
	createCmd := &cobra.Command{
		Use:   "create",
		Short: "Create or update a user account",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.AccountRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/accounts", map[string]any{
				"id": id, "name": name, "kind": kind, "roles": parseCommaList(roles),
				"team": team, "department": dept, "region": region, "password": password,
			}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved user %s (%s) roles=%s\n", res.ID, res.Name, strings.Join(res.Roles, ","))
			})
		},
	}
	createCmd.Flags().StringVar(&id, "id", "", "Account slug ID")
	createCmd.Flags().StringVar(&name, "name", "", "Display name")
	createCmd.Flags().StringVar(&kind, "kind", "human", "Account kind (human|service)")
	createCmd.Flags().StringVar(&roles, "roles", "viewer", "Comma-separated role IDs")
	createCmd.Flags().StringVar(&team, "team", "", "Team")
	createCmd.Flags().StringVar(&dept, "department", "", "Department")
	createCmd.Flags().StringVar(&region, "region", "", "Region")
	createCmd.Flags().StringVar(&password, "password", "", "Optional interactive login password")

	statusCmd := func(use, short, targetStatus string) *cobra.Command {
		return &cobra.Command{
			Use:   use + " <account-id>",
			Short: short,
			Args:  cobra.ExactArgs(1),
			RunE: func(cmd *cobra.Command, args []string) error {
				c := newAPIClient(opts)
				var res store.AccountRecord
				if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/accounts/"+url.PathEscape(args[0])+"/status", map[string]string{"status": targetStatus}, &res); err != nil {
					return err
				}
				return c.render(cmd, res, func(w *tabwriter.Writer) {
					fmt.Fprintf(w, "Account %s status=%s\n", res.ID, res.Status)
				})
			},
		}
	}

	tokCmd := &cobra.Command{Use: "token", Short: "List, issue, and revoke personal author tokens"}
	lsTokCmd := &cobra.Command{
		Use:   "ls <account-id>",
		Short: "List personal author tokens for an account",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				Items []store.AuthorTokenRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/accounts/"+url.PathEscape(args[0])+"/tokens", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "TOKEN_ID\tNAME\tPREFIX\tREVOKED\tCREATED_AT")
				for _, t := range res.Items {
					rev := "-"
					if t.RevokedAt != nil {
						rev = t.RevokedAt.Format(time.RFC3339)
					}
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\n", t.ID, t.Name, t.Prefix, rev, t.CreatedAt.Format(time.RFC3339))
				}
			})
		},
	}
	var tokName string
	var tokDays int
	issueTokCmd := &cobra.Command{
		Use:   "issue <account-id>",
		Short: "Issue a personal CLI author token (bsql_a_*)",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/accounts/"+url.PathEscape(args[0])+"/tokens", map[string]any{"name": tokName, "expiresInDays": tokDays}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Issued author token %v for %s: %v\n", res["tokenId"], args[0], res["token"])
			})
		},
	}
	issueTokCmd.Flags().StringVar(&tokName, "name", "cli-token", "Token label")
	issueTokCmd.Flags().IntVar(&tokDays, "days", 90, "Expiration in days (0 for none)")

	revokeTokCmd := &cobra.Command{
		Use:   "revoke <token-id>",
		Short: "Revoke a personal author token",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodDelete, "/api/v1/author-tokens/"+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Revoked author token %s\n", args[0])
			})
		},
	}
	tokCmd.AddCommand(lsTokCmd, issueTokCmd, revokeTokCmd)

	cmd.AddCommand(lsCmd, createCmd, statusCmd("disable", "Disable an account", "disabled"), statusCmd("enable", "Enable an account", "active"), tokCmd)
	return cmd
}

func newRoleCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "role", Short: "Inspect built-in RBAC matrix and manage custom roles"}

	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List built-in and custom RBAC roles",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				Builtin []store.RoleRecord `json:"builtin"`
				Custom  []store.RoleRecord `json:"custom"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/roles", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "ID\tTYPE\tNAME\tPERMISSIONS")
				for _, r := range res.Builtin {
					fmt.Fprintf(w, "%s\tbuiltin\t%s\t%s\n", r.ID, r.Name, strings.Join(r.Permissions, ","))
				}
				for _, r := range res.Custom {
					fmt.Fprintf(w, "%s\tcustom\t%s\t%s\n", r.ID, r.Name, strings.Join(r.Permissions, ","))
				}
			})
		},
	}

	var rID, rName, rDesc, rPerms string
	createCmd := &cobra.Command{
		Use:   "create",
		Short: "Create or update a custom RBAC role",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.RoleRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/roles", map[string]any{
				"id": rID, "name": rName, "description": rDesc, "permissions": parseCommaList(rPerms),
			}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved role %s (%s) permissions=%s\n", res.ID, res.Name, strings.Join(res.Permissions, ","))
			})
		},
	}
	createCmd.Flags().StringVar(&rID, "id", "", "Custom role slug ID")
	createCmd.Flags().StringVar(&rName, "name", "", "Display name")
	createCmd.Flags().StringVar(&rDesc, "description", "", "Role description")
	createCmd.Flags().StringVar(&rPerms, "permissions", "", "Comma-separated permission keys")

	delCmd := &cobra.Command{
		Use:   "delete <role-id>",
		Short: "Delete a custom RBAC role",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodDelete, "/api/v1/roles/"+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Deleted role %s\n", args[0])
			})
		},
	}

	cmd.AddCommand(lsCmd, createCmd, delCmd)
	return cmd
}

func newConsumerCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "consumer", Short: "Manage AI consumers, API keys, and access bindings"}

	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List registered consumers and key counts",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				Items []struct {
					ID           string                           `json:"id"`
					Name         string                           `json:"name"`
					Kind         string                           `json:"kind"`
					Team         string                           `json:"team"`
					Status       string                           `json:"status"`
					AllowedCIDRs []string                         `json:"allowedCidrs"`
					Credentials  []store.ConsumerCredentialRecord `json:"credentials"`
				} `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/consumers", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "ID\tNAME\tKIND\tTEAM\tSTATUS\tCIDRS\tKEYS")
				for _, cons := range res.Items {
					cidrs := "*"
					if len(cons.AllowedCIDRs) > 0 {
						cidrs = strings.Join(cons.AllowedCIDRs, ",")
					}
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\t%d\n", cons.ID, cons.Name, cons.Kind, cons.Team, cons.Status, cidrs, len(cons.Credentials))
				}
			})
		},
	}

	var cID, cName, cKind, cTeam, cCIDRs string
	createCmd := &cobra.Command{
		Use:   "create",
		Short: "Create or update a consumer",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.ConsumerRecord
			body := map[string]any{
				"id":           cID,
				"name":         cName,
				"kind":         cKind,
				"team":         cTeam,
				"allowedCidrs": parseCommaList(cCIDRs),
			}
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/consumers", body, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved consumer %s (%s)\n", res.ID, res.Name)
			})
		},
	}
	createCmd.Flags().StringVar(&cID, "id", "", "Consumer ID")
	createCmd.Flags().StringVar(&cName, "name", "", "Consumer display name")
	createCmd.Flags().StringVar(&cKind, "kind", "agent", "Consumer kind (agent|service)")
	createCmd.Flags().StringVar(&cTeam, "team", "", "Owning team")
	createCmd.Flags().StringVar(&cCIDRs, "cidrs", "", "Comma-separated IP CIDR allowlist (e.g. 10.0.0.0/8,127.0.0.1/32)")

	consumerStatusCmd := func(use, short, targetStatus string) *cobra.Command {
		return &cobra.Command{
			Use:   use + " <consumer-id>",
			Short: short,
			Args:  cobra.ExactArgs(1),
			RunE: func(cmd *cobra.Command, args []string) error {
				c := newAPIClient(opts)
				var res store.ConsumerRecord
				if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/consumers/"+url.PathEscape(args[0])+"/status", map[string]string{"status": targetStatus}, &res); err != nil {
					return err
				}
				return c.render(cmd, res, func(w *tabwriter.Writer) {
					fmt.Fprintf(w, "Consumer %s status=%s\n", res.ID, res.Status)
				})
			},
		}
	}

	keyCmd := &cobra.Command{Use: "key", Short: "Issue and revoke consumer API keys"}
	var kName string
	var kDays int
	issueKeyCmd := &cobra.Command{
		Use:   "issue <consumer-id>",
		Short: "Issue a consumer API key (bsql_c_*)",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/consumers/"+url.PathEscape(args[0])+"/credentials", map[string]any{"name": kName, "expiresInDays": kDays}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Issued consumer key %v for %s: %v\n", res["credentialId"], args[0], res["token"])
			})
		},
	}
	issueKeyCmd.Flags().StringVar(&kName, "name", "default-key", "Key label")
	issueKeyCmd.Flags().IntVar(&kDays, "days", 90, "Expiration in days")

	revokeKeyCmd := &cobra.Command{
		Use:   "revoke <credential-id>",
		Short: "Revoke a consumer API credential",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodDelete, "/api/v1/credentials/"+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Revoked consumer credential %s\n", args[0])
			})
		},
	}
	keyCmd.AddCommand(issueKeyCmd, revokeKeyCmd)

	bindCmd := &cobra.Command{Use: "binding", Short: "Manage consumer API access bindings"}
	var bLsCons, bLsAPI, bLsEnv string
	lsBindCmd := &cobra.Command{
		Use:   "ls",
		Short: "List consumer API access bindings",
		RunE: func(cmd *cobra.Command, _ []string) error {
			q := url.Values{}
			if bLsCons != "" {
				q.Set("consumerId", bLsCons)
			}
			if bLsAPI != "" {
				q.Set("apiId", bLsAPI)
			}
			if bLsEnv != "" {
				q.Set("environment", bLsEnv)
			}
			path := "/api/v1/bindings"
			if enc := q.Encode(); enc != "" {
				path += "?" + enc
			}
			c := newAPIClient(opts)
			var res struct {
				Items []store.AccessBindingRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, path, nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "BINDING_ID\tCONSUMER\tAPI_ID\tENV\tRATE\tFIELDS")
				for _, b := range res.Items {
					flds := "*"
					if len(b.AllowedFields) > 0 {
						flds = strings.Join(b.AllowedFields, ",")
					}
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%d/m\t%s\n", b.ID, b.ConsumerID, b.APIID, b.Environment, b.RateLimitPerMin, flds)
				}
			})
		},
	}
	lsBindCmd.Flags().StringVar(&bLsCons, "consumer", "", "Filter by consumer ID")
	lsBindCmd.Flags().StringVar(&bLsAPI, "api", "", "Filter by API ID")
	lsBindCmd.Flags().StringVar(&bLsEnv, "env", "", "Filter by environment")

	var bID, bCons, bAPI, bEnv, bFields string
	var bRate int
	createBindCmd := &cobra.Command{
		Use:   "create",
		Short: "Create or update a consumer API access binding",
		RunE: func(cmd *cobra.Command, _ []string) error {
			if bCons == "" || bAPI == "" {
				return errors.New("--consumer and --api are required")
			}
			c := newAPIClient(opts)
			var res store.AccessBindingRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/bindings", map[string]any{
				"id":              bID,
				"consumerId":      bCons,
				"apiId":           bAPI,
				"environment":     bEnv,
				"allowedFields":   parseCommaList(bFields),
				"rateLimitPerMin": bRate,
			}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved binding %s (%s -> %s/%s rate=%d/m)\n", res.ID, res.ConsumerID, res.APIID, res.Environment, res.RateLimitPerMin)
			})
		},
	}
	createBindCmd.Flags().StringVar(&bID, "id", "", "Optional binding ID")
	createBindCmd.Flags().StringVar(&bCons, "consumer", "", "Consumer ID")
	createBindCmd.Flags().StringVar(&bAPI, "api", "", "API ID")
	createBindCmd.Flags().StringVar(&bEnv, "env", defaultProjectEnv("prod"), "Environment (dev|test|prod)")
	createBindCmd.Flags().StringVar(&bFields, "fields", "", "Comma-separated allowed field names")
	createBindCmd.Flags().IntVar(&bRate, "rate", 120, "Rate limit per minute")

	revokeBindCmd := &cobra.Command{
		Use:   "revoke <binding-id>",
		Short: "Revoke an active access binding",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodDelete, "/api/v1/bindings/"+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Revoked access binding %s\n", args[0])
			})
		},
	}
	bindCmd.AddCommand(lsBindCmd, createBindCmd, revokeBindCmd)

	cmd.AddCommand(
		lsCmd,
		createCmd,
		consumerStatusCmd("enable", "Enable a consumer", "active"),
		consumerStatusCmd("disable", "Disable a consumer", "disabled"),
		keyCmd,
		bindCmd,
	)
	return cmd
}

func newWebhookCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "webhook", Short: "Manage outbound governance webhooks"}

	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List outbound governance webhooks",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				Items []store.WebhookRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/webhooks", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "ID\tNAME\tURL\tEVENTS\tENABLED\tSECRET")
				for _, wh := range res.Items {
					ev := "*"
					if len(wh.Events) > 0 {
						ev = strings.Join(wh.Events, ",")
					}
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%t\t%t\n", wh.ID, wh.Name, wh.URL, ev, wh.Enabled, wh.HasSecret)
				}
			})
		},
	}

	var wID, wName, wURL, wEvents, wSecret string
	var wDisabled bool
	createCmd := &cobra.Command{
		Use:   "create",
		Short: "Create or update an outbound governance webhook",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.WebhookRecord
			body := map[string]any{
				"id":      wID,
				"name":    wName,
				"url":     wURL,
				"events":  parseCommaList(wEvents),
				"secret":  wSecret,
				"enabled": !wDisabled,
			}
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/webhooks", body, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved webhook %s (%s -> %s)\n", res.ID, res.Name, res.URL)
			})
		},
	}
	createCmd.Flags().StringVar(&wID, "id", "", "Webhook ID")
	createCmd.Flags().StringVar(&wName, "name", "", "Webhook display name")
	createCmd.Flags().StringVar(&wURL, "url", "", "Target HTTPS/HTTP URL")
	createCmd.Flags().StringVar(&wEvents, "events", "*", "Comma-separated event topics")
	createCmd.Flags().StringVar(&wSecret, "secret", "", "Optional HMAC-SHA256 signing secret")
	createCmd.Flags().BoolVar(&wDisabled, "disabled", false, "Create webhook in disabled state")

	delCmd := &cobra.Command{
		Use:   "delete <webhook-id>",
		Short: "Delete an outbound webhook",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodDelete, "/api/v1/webhooks/"+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Deleted webhook %s\n", args[0])
			})
		},
	}

	testCmd := &cobra.Command{
		Use:   "test <webhook-id>",
		Short: "Send a signed test delivery for an outbound webhook",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/webhooks/"+url.PathEscape(args[0])+"/test", map[string]any{}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Tested webhook %s status=%v delivered=%v\n", args[0], res["status"], res["delivered"])
			})
		},
	}

	cmd.AddCommand(lsCmd, createCmd, delCmd, testCmd)
	return cmd
}

func newTicketCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "ticket", Short: "Request, approve, revoke, and list write approval tickets"}

	var reqAPI, reqEnv, reqReason string
	var reqRows, reqTTL int
	requestCmd := &cobra.Command{
		Use:   "request",
		Short: "Request human approval for a write above the batch threshold",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.WriteTicketRecord
			body := map[string]any{
				"apiId": reqAPI, "environment": reqEnv, "maxEstimatedRows": reqRows,
				"reason": reqReason, "expiresInSeconds": reqTTL,
			}
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/write-tickets", body, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Write ticket %s state=pending api=%s env=%s maxRows=%d\n", res.ID, res.APIID, res.Environment, res.MaxEstimatedRows)
			})
		},
	}
	requestCmd.Flags().StringVar(&reqAPI, "api", "", "API ID the write applies to")
	requestCmd.Flags().StringVar(&reqEnv, "env", "prod", "Environment: dev | test | prod")
	requestCmd.Flags().IntVar(&reqRows, "max-rows", 0, "Maximum estimated affected rows")
	requestCmd.Flags().StringVar(&reqReason, "reason", "", "Business reason for the write")
	requestCmd.Flags().IntVar(&reqTTL, "ttl-seconds", 0, "Request lifetime in seconds (default 86400, 300..604800)")
	_ = requestCmd.MarkFlagRequired("api")
	_ = requestCmd.MarkFlagRequired("max-rows")
	_ = requestCmd.MarkFlagRequired("reason")

	var lsAPI, lsEnv, lsState string
	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List write approval tickets",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			q := url.Values{}
			if lsAPI != "" {
				q.Set("apiId", lsAPI)
			}
			if lsEnv != "" {
				q.Set("environment", lsEnv)
			}
			if lsState != "" {
				q.Set("state", lsState)
			}
			path := "/api/v1/write-tickets"
			if enc := q.Encode(); enc != "" {
				path += "?" + enc
			}
			var res struct {
				Items []store.WriteTicketRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, path, nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res.Items, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "TICKET_ID\tAPI_ID\tENV\tMAX_ROWS\tSTATE\tREQUESTED_BY\tAPPROVED_BY\tEXPIRES_AT")
				for _, t := range res.Items {
					expires := ""
					if t.ExpiresAt != nil {
						expires = t.ExpiresAt.UTC().Format(time.RFC3339)
					}
					fmt.Fprintf(w, "%s\t%s\t%s\t%d\t%s\t%s\t%s\t%s\n", t.ID, t.APIID, t.Environment, t.MaxEstimatedRows, writeTicketState(t), t.RequestedBy, t.ApprovedBy, expires)
				}
			})
		},
	}
	lsCmd.Flags().StringVar(&lsAPI, "api", "", "Filter by API ID")
	lsCmd.Flags().StringVar(&lsEnv, "env", "", "Filter by environment")
	lsCmd.Flags().StringVar(&lsState, "state", "", "Filter by state: pending | approved | consumed | expired")

	var approveTTL int
	approveCmd := &cobra.Command{
		Use:   "approve <ticket-id>",
		Short: "Approve a pending write ticket (separation of duties enforced)",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.WriteTicketRecord
			body := map[string]any{"expiresInSeconds": approveTTL}
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/write-tickets/"+url.PathEscape(args[0])+"/approve", body, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Write ticket %s state=approved api=%s env=%s approvedBy=%s\n", res.ID, res.APIID, res.Environment, res.ApprovedBy)
			})
		},
	}
	approveCmd.Flags().IntVar(&approveTTL, "ttl-seconds", 0, "Ticket lifetime in seconds after approval (default 86400, 300..604800)")

	revokeCmd := &cobra.Command{
		Use:   "revoke <ticket-id>",
		Short: "Revoke an unconsumed write ticket",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.WriteTicketRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/write-tickets/"+url.PathEscape(args[0])+"/revoke", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Write ticket %s revoked\n", res.ID)
			})
		},
	}

	cmd.AddCommand(requestCmd, lsCmd, approveCmd, revokeCmd)
	return cmd
}

func writeTicketState(t store.WriteTicketRecord) string {
	if t.ConsumedAt != nil {
		return "consumed"
	}
	if t.ExpiresAt != nil && !t.ExpiresAt.After(time.Now().UTC()) {
		return "expired"
	}
	if strings.TrimSpace(t.ApprovedBy) == "" {
		return "pending"
	}
	return "approved"
}
