package cli

import (
	"fmt"
	"net/url"
	"os"
	"strings"

	"github.com/spf13/cobra"

	"github.com/andylaijianbo/bastionsql/v2/internal/cli/mcpstdio"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
)

// addMCPStdioCommand registers `bastionsql mcp-stdio`, which lets MCP clients
// that only launch local stdio servers (for example desktop apps) use a
// remote BastionSQL /mcp or /mcp-author endpoint.
func addMCPStdioCommand(root *cobra.Command, opts *cliOpts) {
	var conn consumerConnection
	var author bool
	var delegated string
	cmd := &cobra.Command{
		Use:   "mcp-stdio",
		Short: "Bridge a stdio MCP client to the BastionSQL /mcp endpoint",
		Long: `Reads MCP JSON-RPC messages from stdin and forwards each to the remote
Streamable HTTP endpoint, writing responses to stdout. Diagnostics go to stderr.

Consumer MCP (default) uses --data-server and a consumer or OAuth token
(BASTION_CONSUMER_TOKEN). With --author it bridges /mcp-author on --server with
an author token (BASTION_TOKEN).

Example client configuration:

  {"command": "bastionsql", "args": ["mcp-stdio", "--env", "prod"],
   "env": {"BASTION_DATA_SERVER": "https://data.example.com", "BASTION_CONSUMER_TOKEN": "bsql_c_..."}}`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var endpoint, token string
			if author {
				c := newAPIClient(opts)
				if err := validateServer(c.server); err != nil {
					return err
				}
				if !authn.IsAuthorToken(c.token) {
					return fmt.Errorf("author token required for --author; set BASTION_TOKEN or --token")
				}
				endpoint, token = strings.TrimRight(c.server, "/")+"/mcp-author", c.token
			} else {
				server := strings.TrimRight(text.FirstNonEmpty(conn.server, os.Getenv("BASTION_DATA_SERVER"), opts.Server, opts.profile.DataServer, os.Getenv("BASTION_SERVER"), opts.profile.Server, defaultServer), "/")
				if err := validateServer(server); err != nil {
					return err
				}
				envName := text.FirstNonEmpty(opts.profile.ConsumerTokenEnv, "BASTION_CONSUMER_TOKEN")
				token = text.FirstNonEmpty(conn.token, os.Getenv(envName))
				if !authn.IsConsumerToken(token) && !authn.IsOAuthToken(token) {
					return fmt.Errorf("consumer credential (bsql_c_* or bsql_o_*) required; set %s or --consumer-token", envName)
				}
				endpoint = server + "/mcp?env=" + url.QueryEscape(environment.Normalize(conn.env))
			}
			headers := map[string]string{}
			if d := text.FirstNonEmpty(delegated, os.Getenv("BASTION_DELEGATED_TOKEN")); d != "" {
				headers["X-Delegated-User-Token"] = d
			}
			return mcpstdio.New(mcpstdio.Options{
				Endpoint: endpoint, Token: token, Headers: headers, Log: cmd.ErrOrStderr(),
			}).Run(cmd.Context(), cmd.InOrStdin(), cmd.OutOrStdout())
		},
	}
	conn.flags(cmd)
	cmd.Flags().BoolVar(&author, "author", false, "Bridge /mcp-author with an author token instead of the consumer /mcp")
	cmd.Flags().StringVar(&delegated, "delegated-token", "", "End-user token for on-behalf-of APIs (env: BASTION_DELEGATED_TOKEN)")
	root.AddCommand(cmd)
}
