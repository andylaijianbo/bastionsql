package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"text/tabwriter"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/spf13/cobra"
)

func newSnapshotCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "snapshot", Short: "Export or import portable redacted snapshots via the Control Plane"}

	var outFile string
	exportCmd := &cobra.Command{
		Use:   "export",
		Short: "Download a redacted control-plane SnapshotBundle JSON",
		RunE: func(cmd *cobra.Command, _ []string) error {
			c := newAPIClient(opts)
			raw, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/snapshot/export", nil, nil)
			if err != nil {
				return err
			}
			var pretty any
			if json.Unmarshal(raw, &pretty) == nil {
				if ind, err := json.MarshalIndent(pretty, "", "  "); err == nil {
					raw = append(ind, '\n')
				}
			}
			if outFile == "" || outFile == "-" {
				_, err = cmd.OutOrStdout().Write(raw)
				return err
			}
			if err := os.MkdirAll(filepath.Dir(outFile), 0o755); err != nil {
				return err
			}
			return os.WriteFile(outFile, raw, 0o600)
		},
	}
	exportCmd.Flags().StringVar(&outFile, "out", "-", "Output JSON file path or '-'")

	var inFile string
	importCmd := &cobra.Command{
		Use:   "import",
		Short: "Upload and merge a redacted SnapshotBundle JSON via the Control Plane",
		RunE: func(cmd *cobra.Command, _ []string) error {
			if strings.TrimSpace(inFile) == "" {
				return errors.New("--file (-f) is required")
			}
			raw, err := os.ReadFile(inFile)
			if err != nil {
				return err
			}
			var payload map[string]any
			if err := json.Unmarshal(raw, &payload); err != nil {
				return fmt.Errorf("parse snapshot JSON: %w", err)
			}
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/snapshot/import", payload, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Snapshot imported: %v\n", res)
			})
		},
	}
	importCmd.Flags().StringVarP(&inFile, "file", "f", "", "Snapshot JSON file path")
	_ = importCmd.MarkFlagRequired("file")

	cmd.AddCommand(exportCmd, importCmd)
	return cmd
}

func newDoctorCmd(opts *cliOpts) *cobra.Command {
	return &cobra.Command{
		Use:   "doctor",
		Short: "Diagnose CLI configuration, project manifest, server readiness, and authentication",
		RunE: func(cmd *cobra.Command, _ []string) error {
			type checkItem struct {
				Check  string `json:"check"`
				Status string `json:"status"`
				Detail string `json:"detail"`
			}
			var checks []checkItem
			failed := false

			cfgPath, _ := contextPath(opts.Context)
			cliCfg := opts.profile
			if cliCfg.Server != "" || cliCfg.Token != "" {
				checks = append(checks, checkItem{Check: "cli_config", Status: "PASS", Detail: fmt.Sprintf("%s (server=%s, account=%s)", cfgPath, cliCfg.Server, cliCfg.Account)})
			} else {
				checks = append(checks, checkItem{Check: "cli_config", Status: "WARN", Detail: fmt.Sprintf("No credentials saved in %s", cfgPath)})
			}

			projCfg, projPath := loadProjectConfig()
			if projPath != "" {
				checks = append(checks, checkItem{Check: "project_manifest", Status: "PASS", Detail: fmt.Sprintf("%s (project=%s, defaultEnv=%s)", projPath, projCfg.Project, text.FirstNonEmpty(projCfg.DefaultEnvironment, "prod"))})
			} else {
				checks = append(checks, checkItem{Check: "project_manifest", Status: "INFO", Detail: "No bastionsql.yaml in working directory"})
			}

			c := newAPIClient(opts)
			var ready map[string]any
			if _, err := c.do(cmd.Context(), http.MethodGet, "/readyz", nil, &ready); err != nil {
				failed = true
				checks = append(checks, checkItem{Check: "server_readyz", Status: "FAIL", Detail: err.Error()})
			} else {
				checks = append(checks, checkItem{Check: "server_readyz", Status: "PASS", Detail: fmt.Sprintf("%s ready (version=%v, role=%v)", c.server, ready["version"], ready["role"])})
			}

			if c.token == "" {
				checks = append(checks, checkItem{Check: "authentication", Status: "WARN", Detail: "No author token configured; run `bastionsql login` or set BASTION_TOKEN"})
			} else {
				var who struct {
					Account struct {
						ID    string   `json:"id"`
						Roles []string `json:"roles"`
					} `json:"account"`
				}
				if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/whoami", nil, &who); err != nil {
					failed = true
					checks = append(checks, checkItem{Check: "authentication", Status: "FAIL", Detail: err.Error()})
				} else {
					checks = append(checks, checkItem{Check: "authentication", Status: "PASS", Detail: fmt.Sprintf("Authenticated as %s (%s)", who.Account.ID, strings.Join(who.Account.Roles, ","))})
				}
			}

			if err := c.render(cmd, map[string]any{"server": c.server, "healthy": !failed, "checks": checks}, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "CHECK\tSTATUS\tDETAIL")
				for _, ch := range checks {
					fmt.Fprintf(w, "%s\t%s\t%s\n", ch.Check, ch.Status, ch.Detail)
				}
			}); err != nil {
				return err
			}
			if failed {
				return errors.New("doctor detected failing checks")
			}
			return nil
		},
	}
}
