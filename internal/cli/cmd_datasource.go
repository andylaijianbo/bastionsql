package cli

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"text/tabwriter"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/spf13/cobra"
)

func newDatasourceCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "datasource", Short: "Manage governed database and HTTP upstream datasources"}

	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List registered datasources",
		RunE: func(cmd *cobra.Command, _ []string) error {
			c := newAPIClient(opts)
			var res struct {
				Items []store.DatasourceRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/datasources", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "ID\tNAME\tDIALECT\tENV\tSTATUS\tOWNER_TEAM")
				for _, ds := range res.Items {
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\n", ds.ID, ds.Name, ds.Dialect, ds.Environment, ds.Status, ds.OwnerTeam)
				}
			})
		},
	}

	var id, name, dialect, env, dsn, ownerTeam string
	createCmd := &cobra.Command{
		Use:   "create",
		Short: "Register or update an encrypted datasource connection",
		RunE: func(cmd *cobra.Command, _ []string) error {
			c := newAPIClient(opts)
			var res store.DatasourceRecord
			body := map[string]any{
				"id":               id,
				"name":             name,
				"dialect":          dialect,
				"environment":      env,
				"connectionString": dsn,
				"ownerTeam":        ownerTeam,
			}
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/datasources", body, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved datasource %s (%s, dialect=%s, env=%s)\n", res.ID, res.Name, res.Dialect, res.Environment)
			})
		},
	}
	createCmd.Flags().StringVar(&id, "id", "", "Datasource ID")
	createCmd.Flags().StringVar(&name, "name", "", "Datasource display name")
	createCmd.Flags().StringVar(&dialect, "dialect", "postgresql", "Dialect (postgresql|mysql|sqlite|starrocks|doris|clickhouse|trino|sqlserver|oracle|http-upstream)")
	createCmd.Flags().StringVar(&env, "env", defaultProjectEnv("dev"), "Environment (dev|test|prod)")
	createCmd.Flags().StringVar(&dsn, "dsn", "", "Connection string / DSN / base URL")
	createCmd.Flags().StringVar(&ownerTeam, "owner-team", "", "Owning team")
	_ = createCmd.MarkFlagRequired("name")

	testCmd := &cobra.Command{
		Use:   "test <datasource-id>",
		Short: "Test datasource connectivity and latency",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/datasources/"+url.PathEscape(args[0])+"/test", map[string]any{}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Datasource %s status=%v latencyMs=%v message=%v\n", args[0], res["status"], res["latencyMs"], res["message"])
			})
		},
	}

	schemaCmd := &cobra.Command{
		Use:   "schema <datasource-id>",
		Short: "Introspect tables and columns for a registered datasource",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/datasources/"+url.PathEscape(args[0])+"/schema", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "TABLE\tCOLUMNS")
				tables, _ := res["tables"].([]any)
				for _, rawTbl := range tables {
					tbl, _ := rawTbl.(map[string]any)
					colsRaw, _ := tbl["columns"].([]any)
					colNames := make([]string, 0, len(colsRaw))
					for _, rc := range colsRaw {
						if cm, ok := rc.(map[string]any); ok {
							colNames = append(colNames, fmt.Sprintf("%v:%v", cm["name"], cm["type"]))
						}
					}
					fmt.Fprintf(w, "%v\t%s\n", tbl["name"], strings.Join(colNames, ", "))
				}
			})
		},
	}

	cmd.AddCommand(lsCmd, createCmd, testCmd, schemaCmd)
	return cmd
}
