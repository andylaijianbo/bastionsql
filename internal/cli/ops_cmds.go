package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/bastionsql/bastionsql/internal/config"
	"github.com/bastionsql/bastionsql/internal/kernel/bundle"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	"github.com/bastionsql/bastionsql/internal/store/postgres"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
	"github.com/spf13/cobra"
)

func openStoreFromConfig(ctx context.Context, cfg config.Config, assets AssetsBundle) (store.Store, *crypto.KeyRing, error) {
	if err := cfg.EnsureEphemeralKeys(); err != nil {
		return nil, nil, err
	}
	kr, err := crypto.NewKeyRing(cfg.MasterKeyID, []byte(cfg.MasterKey))
	if err != nil {
		return nil, nil, err
	}
	if cfg.PreviousMasterKey != "" && cfg.PreviousKeyID != "" {
		_ = kr.AddKey(cfg.PreviousKeyID, []byte(cfg.PreviousMasterKey))
	}

	if cfg.PGURL != "" || strings.EqualFold(cfg.StoreDialect, "postgresql") || strings.EqualFold(cfg.StoreDialect, "postgres") {
		st, err := postgres.NewStore(ctx, postgres.Options{
			ConnURL:      cfg.PGURL,
			Schema:       cfg.PGSchema,
			MigrationsFS: assets.MigrationsFS,
			KeyRing:      kr,
			HMACKey:      []byte(cfg.AuditHMACKey),
		})
		return st, kr, err
	}

	st, err := sqlite.NewStore(ctx, cfg.StoreDSN, assets.MigrationsFS, kr, []byte(cfg.AuditHMACKey))
	return st, kr, err
}

func newSyncCmd(assets AssetsBundle) *cobra.Command {
	syncCmd := &cobra.Command{
		Use:   "sync",
		Short: "Export or import portable BastionSQL configuration bundles",
	}

	var outFile string
	var inFile string
	cfg := config.LoadFromEnv()

	exportCmd := &cobra.Command{
		Use:   "export",
		Short: "Export portable redacted snapshot JSON to file or stdout",
		RunE: func(cmd *cobra.Command, _ []string) error {
			st, _, err := openStoreFromConfig(cmd.Context(), cfg, assets)
			if err != nil {
				return err
			}
			defer func() { _ = st.Close() }()

			snap, err := bundle.Export(cmd.Context(), st)
			if err != nil {
				return err
			}
			b, err := json.MarshalIndent(snap, "", "  ")
			if err != nil {
				return err
			}
			if outFile == "" || outFile == "-" {
				_, err = fmt.Println(string(b))
				return err
			}
			return os.WriteFile(outFile, append(b, '\n'), 0o600)
		},
	}
	exportCmd.Flags().StringVar(&outFile, "out", "-", "Output JSON file path or '-' for stdout")
	exportCmd.Flags().StringVar(&cfg.StoreDSN, "store-dsn", cfg.StoreDSN, "SQLite store path")
	exportCmd.Flags().StringVar(&cfg.PGURL, "pg-url", cfg.PGURL, "PostgreSQL URL")

	importCmd := &cobra.Command{
		Use:   "import",
		Short: "Import portable snapshot JSON bundle into Store",
		RunE: func(cmd *cobra.Command, _ []string) error {
			raw, err := os.ReadFile(inFile)
			if err != nil {
				return err
			}
			var snap bundle.SnapshotBundle
			if err := json.Unmarshal(raw, &snap); err != nil {
				return err
			}
			st, _, err := openStoreFromConfig(cmd.Context(), cfg, assets)
			if err != nil {
				return err
			}
			defer func() { _ = st.Close() }()

			sum, err := bundle.Import(cmd.Context(), st, "cli-sync", &snap)
			if err != nil {
				return err
			}
			out, _ := json.MarshalIndent(sum, "", "  ")
			fmt.Println(string(out))
			return nil
		},
	}
	importCmd.Flags().StringVar(&inFile, "file", "", "Snapshot JSON file path")
	_ = importCmd.MarkFlagRequired("file")
	importCmd.Flags().StringVar(&cfg.StoreDSN, "store-dsn", cfg.StoreDSN, "SQLite store path")
	importCmd.Flags().StringVar(&cfg.PGURL, "pg-url", cfg.PGURL, "PostgreSQL URL")

	syncCmd.AddCommand(exportCmd, importCmd)
	return syncCmd
}

func newKeyCmd(assets AssetsBundle) *cobra.Command {
	keyCmd := &cobra.Command{
		Use:   "key",
		Short: "Manage AES-256-GCM KeyRing encryption keys",
	}

	cfg := config.LoadFromEnv()
	var newKeyID string
	var newSecret string

	rotateCmd := &cobra.Command{
		Use:   "rotate",
		Short: "Re-encrypt all persisted datasource credentials using a new KeyRing key ID",
		RunE: func(cmd *cobra.Command, _ []string) error {
			st, kr, err := openStoreFromConfig(cmd.Context(), cfg, assets)
			if err != nil {
				return err
			}
			defer func() { _ = st.Close() }()

			if err := kr.RotateActive(newKeyID, []byte(newSecret)); err != nil {
				return err
			}
			n, err := st.ReEncryptAllDatasources(cmd.Context())
			if err != nil {
				return err
			}
			fmt.Printf("Rotated active key to %q and re-encrypted %d datasource(s)\n", newKeyID, n)
			return nil
		},
	}
	rotateCmd.Flags().StringVar(&newKeyID, "new-key-id", "k2", "New active KeyRing ID")
	rotateCmd.Flags().StringVar(&newSecret, "new-secret", "", "New master key secret")
	_ = rotateCmd.MarkFlagRequired("new-secret")
	rotateCmd.Flags().StringVar(&cfg.MasterKeyID, "old-key-id", cfg.MasterKeyID, "Current active key ID")
	rotateCmd.Flags().StringVar(&cfg.MasterKey, "old-secret", cfg.MasterKey, "Current master key secret")
	rotateCmd.Flags().StringVar(&cfg.StoreDSN, "store-dsn", cfg.StoreDSN, "SQLite store path")
	rotateCmd.Flags().StringVar(&cfg.PGURL, "pg-url", cfg.PGURL, "PostgreSQL URL")

	keyCmd.AddCommand(rotateCmd)
	return keyCmd
}

func newStoreCmd(assets AssetsBundle) *cobra.Command {
	storeCmd := &cobra.Command{
		Use:   "store",
		Short: "Manage metadata Store schema migrations, SQLite backups, and restores",
	}

	cfg := config.LoadFromEnv()
	var srcPath, dstPath string

	migrateCmd := &cobra.Command{
		Use:   "migrate",
		Short: "Apply embedded SQL migrations to SQLite or PostgreSQL 16",
		RunE: func(cmd *cobra.Command, _ []string) error {
			st, _, err := openStoreFromConfig(cmd.Context(), cfg, assets)
			if err != nil {
				return err
			}
			defer func() { _ = st.Close() }()
			fmt.Printf("Migrations verified and applied for %s store\n", st.Dialect())
			return nil
		},
	}
	migrateCmd.Flags().StringVar(&cfg.StoreDSN, "store-dsn", cfg.StoreDSN, "SQLite store path")
	migrateCmd.Flags().StringVar(&cfg.PGURL, "pg-url", cfg.PGURL, "PostgreSQL URL")

	backupCmd := &cobra.Command{
		Use:   "backup",
		Short: "Back up SQLite metadata file cleanly",
		RunE: func(_ *cobra.Command, _ []string) error {
			return copyFile(srcPath, dstPath)
		},
	}
	backupCmd.Flags().StringVar(&srcPath, "from", cfg.StoreDSN, "Source SQLite file path")
	backupCmd.Flags().StringVar(&dstPath, "to", "bastionsql-meta.backup.db", "Backup output path")

	restoreCmd := &cobra.Command{
		Use:   "restore",
		Short: "Restore SQLite metadata file from backup",
		RunE: func(_ *cobra.Command, _ []string) error {
			return copyFile(srcPath, dstPath)
		},
	}
	restoreCmd.Flags().StringVar(&srcPath, "from", "bastionsql-meta.backup.db", "Backup file path")
	restoreCmd.Flags().StringVar(&dstPath, "to", cfg.StoreDSN, "Target SQLite store path")

	storeCmd.AddCommand(migrateCmd, backupCmd, restoreCmd)
	return storeCmd
}

func newAuditCmd(assets AssetsBundle) *cobra.Command {
	auditCmd := &cobra.Command{
		Use:   "audit",
		Short: "Audit log verification commands",
	}
	cfg := config.LoadFromEnv()

	verifyCmd := &cobra.Command{
		Use:   "verify",
		Short: "Verify HMAC-SHA256 tamper-evident hash chain across all audit records",
		RunE: func(cmd *cobra.Command, _ []string) error {
			st, _, err := openStoreFromConfig(cmd.Context(), cfg, assets)
			if err != nil {
				return err
			}
			defer func() { _ = st.Close() }()

			if err := st.VerifyAuditChain(cmd.Context()); err != nil {
				return fmt.Errorf("audit chain verification FAILED: %w", err)
			}
			events, err := st.ListAuditEvents(cmd.Context(), 100000)
			if err != nil {
				return err
			}
			fmt.Printf("Audit HMAC hash chain OK (%d events verified)\n", len(events))
			return nil
		},
	}
	verifyCmd.Flags().StringVar(&cfg.StoreDSN, "store-dsn", cfg.StoreDSN, "SQLite store path")
	verifyCmd.Flags().StringVar(&cfg.PGURL, "pg-url", cfg.PGURL, "PostgreSQL URL")
	verifyCmd.Flags().StringVar(&cfg.AuditHMACKey, "hmac-key", cfg.AuditHMACKey, "Audit HMAC key")

	auditCmd.AddCommand(verifyCmd)
	return auditCmd
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer func() { _ = out.Close() }()
	_, err = io.Copy(out, in)
	return err
}
