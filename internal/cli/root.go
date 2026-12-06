package cli

import (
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
}

// NewRootCmd constructs the bastionsql CLI root command.
func NewRootCmd(assets AssetsBundle) *cobra.Command {
	root := &cobra.Command{
		Use:          "bastionsql",
		Short:        "BastionSQL — The Governed SQL-to-API & MCP Gateway for AI Agents",
		SilenceUsage: true,
	}

	root.AddCommand(
		newDemoCmd(assets),
		newServerCmd(assets),
		newHealthcheckCmd(),
		newSyncCmd(assets),
		newKeyCmd(assets),
		newStoreCmd(assets),
		newAuditCmd(assets),
	)

	return root
}

// Execute runs the CLI and exits non-zero on failure.
func Execute(assets AssetsBundle) {
	if err := NewRootCmd(assets).Execute(); err != nil {
		fmt.Fprintf(os.Stderr, "bastionsql: %v\n", err)
		os.Exit(1)
	}
}
