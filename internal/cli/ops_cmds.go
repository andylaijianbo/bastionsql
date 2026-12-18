package cli

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/bastionsql/bastionsql/internal/config"
	"github.com/bastionsql/bastionsql/internal/governance/bundle"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	"github.com/bastionsql/bastionsql/internal/store/postgres"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
	"github.com/spf13/cobra"
	_ "modernc.org/sqlite"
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
		st, err := postgres.NewStore(ctx, postgres.Options{ConnURL: cfg.PGURL, Schema: cfg.PGSchema, MigrationsFS: assets.MigrationsFS, KeyRing: kr, HMACKey: []byte(cfg.AuditHMACKey)})
		return st, kr, err
	}
	st, err := sqlite.NewStore(ctx, cfg.StoreDSN, assets.MigrationsFS, kr, []byte(cfg.AuditHMACKey))
	return st, kr, err
}

func bindStoreFlags(cmd *cobra.Command, cfg *config.Config) {
	cmd.Flags().StringVar(&cfg.StoreDSN, "store-dsn", cfg.StoreDSN, "SQLite store path")
	cmd.Flags().StringVar(&cfg.PGURL, "pg-url", cfg.PGURL, "PostgreSQL URL")
}

func newSyncCmd(assets AssetsBundle) *cobra.Command {
	syncCmd, cfg := &cobra.Command{Use: "sync", Short: "Export or import portable BastionSQL bundles"}, config.LoadFromEnv()
	var outFile, inFile string
	exportCmd := &cobra.Command{Use: "export", Short: "Export portable redacted snapshot JSON", RunE: func(cmd *cobra.Command, _ []string) error {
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
	}}
	exportCmd.Flags().StringVar(&outFile, "out", "-", "Output JSON file or '-'")
	bindStoreFlags(exportCmd, &cfg)

	importCmd := &cobra.Command{Use: "import", Short: "Import portable snapshot JSON bundle", RunE: func(cmd *cobra.Command, _ []string) error {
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
	}}
	importCmd.Flags().StringVar(&inFile, "file", "", "Snapshot JSON file path")
	_ = importCmd.MarkFlagRequired("file")
	bindStoreFlags(importCmd, &cfg)
	syncCmd.AddCommand(exportCmd, importCmd)
	return syncCmd
}

func newKeyCmd(assets AssetsBundle) *cobra.Command {
	keyCmd, cfg := &cobra.Command{Use: "key", Short: "Manage AES-256-GCM KeyRing keys"}, config.LoadFromEnv()
	var newKeyID, newSecret string
	rotateCmd := &cobra.Command{Use: "rotate", Short: "Re-encrypt all persisted datasource credentials", RunE: func(cmd *cobra.Command, _ []string) error {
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
	}}
	rotateCmd.Flags().StringVar(&newKeyID, "new-key-id", "k2", "New active KeyRing ID")
	rotateCmd.Flags().StringVar(&newSecret, "new-secret", "", "New master key secret")
	_ = rotateCmd.MarkFlagRequired("new-secret")
	rotateCmd.Flags().StringVar(&cfg.MasterKeyID, "old-key-id", cfg.MasterKeyID, "Current key ID")
	rotateCmd.Flags().StringVar(&cfg.MasterKey, "old-secret", cfg.MasterKey, "Current key secret")
	bindStoreFlags(rotateCmd, &cfg)
	keyCmd.AddCommand(rotateCmd)
	return keyCmd
}

func newStoreCmd(assets AssetsBundle) *cobra.Command {
	storeCmd, cfg := &cobra.Command{Use: "store", Short: "Manage metadata Store migrations and backups"}, config.LoadFromEnv()
	var backupFrom, backupTo, restoreFrom, restoreTo string
	migrateCmd := &cobra.Command{Use: "migrate", Short: "Apply SQL migrations", RunE: func(cmd *cobra.Command, _ []string) error {
		st, _, err := openStoreFromConfig(cmd.Context(), cfg, assets)
		if err != nil {
			return err
		}
		defer func() { _ = st.Close() }()
		fmt.Printf("Migrations verified and applied for %s store\n", st.Dialect())
		return nil
	}}
	bindStoreFlags(migrateCmd, &cfg)
	backupCmd := &cobra.Command{Use: "backup", Short: "Create a consistent online backup of SQLite metadata store via VACUUM INTO", RunE: func(cmd *cobra.Command, _ []string) error {
		return vacuumBackupSQLite(cmd.Context(), backupFrom, backupTo)
	}}
	backupCmd.Flags().StringVar(&backupFrom, "from", cfg.StoreDSN, "Source SQLite path")
	backupCmd.Flags().StringVar(&backupTo, "to", "bastionsql-meta.backup.db", "Backup output path")
	restoreCmd := &cobra.Command{Use: "restore", Short: "Restore SQLite metadata file", RunE: func(_ *cobra.Command, _ []string) error { return copyFile(restoreFrom, restoreTo) }}
	restoreCmd.Flags().StringVar(&restoreFrom, "from", "bastionsql-meta.backup.db", "Backup file path")
	restoreCmd.Flags().StringVar(&restoreTo, "to", cfg.StoreDSN, "Target SQLite path")
	storeCmd.AddCommand(migrateCmd, backupCmd, restoreCmd)
	return storeCmd
}

func newAuditCmd(assets AssetsBundle) *cobra.Command {
	auditCmd, cfg := &cobra.Command{Use: "audit", Short: "Audit log verification commands"}, config.LoadFromEnv()
	var checkpointPath string
	verifyCmd := &cobra.Command{Use: "verify", Short: "Verify HMAC-SHA256 tamper-evident hash chain", RunE: func(cmd *cobra.Command, _ []string) error {
		st, _, err := openStoreFromConfig(cmd.Context(), cfg, assets)
		if err != nil {
			return err
		}
		defer func() { _ = st.Close() }()
		if err := st.VerifyAuditChain(cmd.Context()); err != nil {
			return fmt.Errorf("AUDIT VERIFICATION FAILED: %w", err)
		}
		events, err := st.ListAuditEvents(cmd.Context(), 1000)
		if err != nil {
			return err
		}
		fmt.Printf("Audit chain verified OK (%d recent events checked)\n", len(events))
		if checkpointPath == "" {
			return nil
		}
		anchor, err := audit.ReadCheckpoint(checkpointPath)
		if err != nil {
			return fmt.Errorf("read audit checkpoint: %w", err)
		}
		anchored, err := st.GetAuditEvent(cmd.Context(), anchor.Seq)
		if err != nil {
			return err
		}
		if anchored == nil {
			return fmt.Errorf("AUDIT CHECKPOINT FAILED: anchored seq %d is missing from the chain", anchor.Seq)
		}
		if err := audit.VerifyCheckpoint(*anchor, []audit.Event{*anchored}); err != nil {
			return fmt.Errorf("AUDIT CHECKPOINT FAILED: %w", err)
		}
		fmt.Printf("Audit checkpoint verified OK (seq %d, anchored %s)\n", anchor.Seq, anchor.ExportedAt.Format("2006-01-02T15:04:05Z"))
		return nil
	}}
	bindStoreFlags(verifyCmd, &cfg)
	verifyCmd.Flags().StringVar(&cfg.AuditHMACKey, "hmac-key", cfg.AuditHMACKey, "Audit HMAC key")
	verifyCmd.Flags().StringVar(&checkpointPath, "checkpoint", "", "External audit checkpoint JSON to compare against")

	var checkpointOut string
	checkpointCmd := &cobra.Command{Use: "checkpoint", Short: "Write the current audit chain tip to an external checkpoint file", RunE: func(cmd *cobra.Command, _ []string) error {
		st, _, err := openStoreFromConfig(cmd.Context(), cfg, assets)
		if err != nil {
			return err
		}
		defer func() { _ = st.Close() }()
		events, err := st.ListAuditEvents(cmd.Context(), 1)
		if err != nil {
			return err
		}
		if len(events) == 0 {
			return fmt.Errorf("audit chain is empty")
		}
		tip := events[0]
		cp := audit.Checkpoint{Seq: tip.Seq, EventHash: tip.EventHash, EventCreatedAt: tip.CreatedAt}
		if err := audit.WriteCheckpoint(checkpointOut, cp); err != nil {
			return err
		}
		fmt.Printf("Audit checkpoint written to %s (seq %d)\n", checkpointOut, tip.Seq)
		return nil
	}}
	bindStoreFlags(checkpointCmd, &cfg)
	checkpointCmd.Flags().StringVar(&cfg.AuditHMACKey, "hmac-key", cfg.AuditHMACKey, "Audit HMAC key")
	checkpointCmd.Flags().StringVar(&checkpointOut, "out", "audit-checkpoint.json", "Checkpoint output path")
	auditCmd.AddCommand(verifyCmd, checkpointCmd)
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
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

func vacuumBackupSQLite(ctx context.Context, src, dst string) error {
	srcAbs, err := filepath.Abs(src)
	if err != nil {
		return err
	}
	dstAbs, err := filepath.Abs(dst)
	if err != nil {
		return err
	}
	if srcAbs == dstAbs {
		return fmt.Errorf("backup destination must differ from source %s", srcAbs)
	}
	if _, err := os.Stat(srcAbs); err != nil {
		return fmt.Errorf("stat source sqlite db: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(dstAbs), 0o755); err != nil {
		return err
	}
	db, err := sql.Open("sqlite", srcAbs)
	if err != nil {
		return fmt.Errorf("open source sqlite db: %w", err)
	}
	defer func() { _ = db.Close() }()
	tmp := dstAbs + ".tmp"
	_ = os.Remove(tmp)
	if _, err := db.ExecContext(ctx, `VACUUM INTO ?`, tmp); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("sqlite VACUUM INTO backup failed: %w", err)
	}
	_ = os.Remove(dstAbs)
	if err := os.Rename(tmp, dstAbs); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
