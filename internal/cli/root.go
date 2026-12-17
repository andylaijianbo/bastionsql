package cli

import (
	"errors"
	"fmt"
	"io/fs"
	"os"

	"github.com/spf13/cobra"
)

// AssetsBundle holds the 4 embedded filesystems compiled into the bastionsql binary.
type AssetsBundle struct {
	WebFS        fs.FS
	MigrationsFS fs.FS
	ConfigFS     fs.FS
	AdrFS        fs.FS
	Version      string
	Commit       string
	BuildDate    string
}

// NewRootCmd constructs the bastionsql CLI root command.
func NewRootCmd(assets AssetsBundle) *cobra.Command {
	root := &cobra.Command{
		Use:           "bastionsql",
		Short:         "BastionSQL — The Governed SQL-to-API & MCP Gateway for AI Agents",
		SilenceUsage:  true,
		SilenceErrors: true,
	}

	var opts cliOpts
	root.PersistentFlags().StringVar(&opts.Context, "context", "", "Named CLI context (env: BASTION_CONTEXT)")
	root.PersistentPreRunE = func(cmd *cobra.Command, _ []string) error {
		switch opts.Output {
		case "table", "json", "yaml", "yml":
		default:
			return fmt.Errorf("unknown output format %q", opts.Output)
		}
		return opts.selectContext(cmd)
	}
	root.PersistentFlags().StringVar(&opts.Server, "server", "", "BastionSQL Control Plane URL (env: BASTION_SERVER)")
	root.PersistentFlags().StringVar(&opts.Token, "token", "", "Author token (env: BASTION_TOKEN)")
	root.PersistentFlags().StringVarP(&opts.Output, "output", "o", "table", "Output format: table | json | yaml")

	root.AddCommand(
		newDemoCmd(assets),
		newServerCmd(assets),
		newHealthcheckCmd(),
		newSyncCmd(assets),
		newKeyCmd(assets),
		newStoreCmd(assets),
		newAuditCmd(assets),
	)
	addPlatformCmds(root, &opts, assets)
	addConsumerCommands(root, &opts)

	return root
}

var errDrift = errors.New("detected drift")

// Execute runs the CLI and exits non-zero on failure.
func Execute(assets AssetsBundle) {
	if err := NewRootCmd(assets).Execute(); err != nil {
		fmt.Fprintf(os.Stderr, "bastionsql: %v\n", err)
		if errors.Is(err, errDrift) {
			os.Exit(2)
		}
		os.Exit(1)
	}
}
