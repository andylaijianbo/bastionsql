package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"text/tabwriter"

	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/spf13/cobra"
)

type consumerConnection struct {
	server, token, env string
}

func (conn *consumerConnection) flags(cmd *cobra.Command) {
	cmd.Flags().StringVar(&conn.server, "data-server", "", "Data plane URL (env: BASTION_DATA_SERVER)")
	cmd.Flags().StringVar(&conn.token, "consumer-token", "", "Consumer credential (env: BASTION_CONSUMER_TOKEN)")
	cmd.Flags().StringVar(&conn.env, "env", defaultProjectEnv(environment.Prod), "Target environment")
}

func (conn consumerConnection) client(opts *cliOpts) (*apiClient, error) {
	if !environment.Valid(conn.env) {
		return nil, fmt.Errorf("unknown environment %q", conn.env)
	}
	c := newAPIClient(opts)
	c.server = strings.TrimRight(text.FirstNonEmpty(conn.server, os.Getenv("BASTION_DATA_SERVER"), opts.Server, opts.profile.DataServer, os.Getenv("BASTION_SERVER"), opts.profile.Server, "http://127.0.0.1:4174"), "/")
	if err := validateServer(c.server); err != nil {
		return nil, err
	}
	envName := text.FirstNonEmpty(opts.profile.ConsumerTokenEnv, "BASTION_CONSUMER_TOKEN")
	c.token = text.FirstNonEmpty(conn.token, os.Getenv(envName))
	if !strings.HasPrefix(c.token, "bsql_c_") {
		return nil, fmt.Errorf("consumer credential required; set %s or --consumer-token", envName)
	}
	c.http.CheckRedirect = func(*http.Request, []*http.Request) error { return errors.New("data plane redirect refused") }
	return c, nil
}

func addConsumerCommands(root *cobra.Command, opts *cliOpts) {
	var discoverConn consumerConnection
	discover := &cobra.Command{Use: "discover", Short: "List APIs granted to your consumer identity", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
		c, err := discoverConn.client(opts)
		if err != nil {
			return err
		}
		var res struct {
			ConsumerID string `json:"consumerId"`
			APIs       []struct {
				APIID       string `json:"apiId"`
				Name        string `json:"name"`
				Method      string `json:"method"`
				Path        string `json:"path"`
				Kind        string `json:"kind"`
				Environment string `json:"environment"`
				ToolName    string `json:"toolName"`
				Toolset     string `json:"toolset"`
				SideEffect  string `json:"sideEffect"`
				Description string `json:"description"`
			} `json:"apis"`
		}
		if _, err = c.do(cmd.Context(), http.MethodGet, "/svc/_catalog?env="+url.QueryEscape(environment.Normalize(discoverConn.env)), nil, &res); err != nil {
			return err
		}
		return c.render(cmd, res, func(w *tabwriter.Writer) {
			fmt.Fprintln(w, "API_ID\tMETHOD\tPATH\tENV\tNAME")
			for _, it := range res.APIs {
				fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\n", it.APIID, it.Method, it.Path, it.Environment, it.Name)
			}
		})
	}}
	discoverConn.flags(discover)
	var describeConn, callConn consumerConnection
	describe := &cobra.Command{Use: "describe <api-id>", Short: "Show an authorized API's inputs, effective fields and limits", Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		return describeConn.runTool(cmd, opts, "bastion_describe_api", map[string]any{"apiId": args[0]})
	}}
	describeConn.flags(describe)
	var params, fields, cursor, idempotencyKey, ticket string
	var dryRun bool
	call := &cobra.Command{Use: "call <api-id>", Short: "Invoke a released API as a consumer", Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		var input map[string]any
		dec := json.NewDecoder(strings.NewReader(params))
		dec.UseNumber()
		if !json.Valid([]byte(params)) {
			return errors.New("--params must be a JSON object")
		}
		if err := dec.Decode(&input); err != nil || input == nil {
			return errors.New("--params must be a JSON object")
		}
		payload := map[string]any{"apiId": args[0], "params": input, "fields": text.SplitCSV(fields), "cursor": cursor, "idempotencyKey": idempotencyKey, "approvalTicketId": ticket}
		if dryRun {
			payload["mode"] = "dry-run"
		}
		return callConn.runTool(cmd, opts, "bastion_invoke_api", payload)
	}}
	callConn.flags(call)
	call.Flags().StringVar(&params, "params", "{}", "Request parameters as a JSON object")
	call.Flags().StringVar(&fields, "fields", "", "Comma-separated projected fields")
	call.Flags().StringVar(&cursor, "cursor", "", "Pagination cursor returned by a previous call")
	call.Flags().StringVar(&idempotencyKey, "idempotency-key", "", "Stable key for an idempotent write")
	call.Flags().StringVar(&ticket, "approval-ticket", "", "Write approval ticket, when required")
	call.Flags().BoolVar(&dryRun, "dry-run", false, "Ask the data plane for a dry run")
	root.AddCommand(discover, describe, call)
}

func (conn consumerConnection) runTool(cmd *cobra.Command, opts *cliOpts, name string, arguments map[string]any) error {
	c, err := conn.client(opts)
	if err != nil {
		return err
	}
	if token := os.Getenv("BASTION_DELEGATED_TOKEN"); name == "bastion_invoke_api" && token != "" {
		c.headers = http.Header{"X-Delegated-User-Token": {token}}
	}
	req := map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": name, "arguments": arguments}}
	var rpc struct {
		Result struct {
			IsError    bool            `json:"isError"`
			Structured json.RawMessage `json:"structuredContent"`
			Content    []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if _, err = c.do(cmd.Context(), http.MethodPost, "/mcp?env="+url.QueryEscape(environment.Normalize(conn.env)), req, &rpc); err != nil {
		return err
	}
	if rpc.Error != nil {
		return fmt.Errorf("MCP: %s", rpc.Error.Message)
	}
	if rpc.Result.IsError {
		for _, entry := range rpc.Result.Content {
			if entry.Text != "" {
				return errors.New(entry.Text)
			}
		}
		return errors.New("data plane invocation failed")
	}
	if !json.Valid(rpc.Result.Structured) {
		return errors.New("data plane omitted structuredContent")
	}
	// JSON is the natural terminal representation of a contract or result set.
	if c.output == "table" {
		c.output = "json"
	}
	return c.render(cmd, rpc.Result.Structured, nil)
}
