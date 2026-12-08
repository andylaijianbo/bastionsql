package cli

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/spf13/cobra"
)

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
				"version":   text.FirstNonEmpty(assets.Version, "dev"),
				"commit":    text.FirstNonEmpty(assets.Commit, "none"),
				"buildDate": text.FirstNonEmpty(assets.BuildDate, "unknown"),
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
			if tok := text.FirstNonEmpty(opts.Token, os.Getenv("BASTION_TOKEN")); tok != "" {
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
