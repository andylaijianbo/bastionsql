package app

import (
	"context"
	"database/sql"
	"encoding/hex"
	"fmt"
	"io/fs"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/config"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto/kms"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/postgres"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqldialect"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlstore"
)

// MetadataStore exposes startup capabilities only to the composition layer.
type MetadataStore interface {
	store.Store
	DB() *sql.DB
	MigrationStatus() store.MigrationStatus
}

// PrepareKeys resolves the configured key provider, installs the resulting
// data key in cfg, and derives the audit and parameter-hash subkeys. External
// providers are contacted here, so an unavailable Vault or KMS fails startup
// before the store is opened.
func PrepareKeys(ctx context.Context, cfg *config.Config) error {
	provider := strings.ToLower(strings.TrimSpace(cfg.KeyProvider))
	if provider != "" && provider != "env" && provider != "environment" {
		mat, err := kms.Resolve(ctx, kms.Options{
			Provider: provider, KeyID: cfg.MasterKeyID, PreviousKeyID: cfg.PreviousKeyID,
			VaultAddr: cfg.VaultAddr, VaultToken: cfg.VaultToken, VaultNamespace: cfg.VaultNamespace,
			VaultTransitKey: cfg.VaultTransitKey, VaultCiphertext: cfg.VaultCiphertext,
			PreviousVaultCipher: cfg.PreviousVaultCiphertext, VaultCACert: cfg.VaultCACert,
			AWSRegion: cfg.AWSRegion, AWSEndpoint: cfg.AWSKMSEndpoint,
			AWSKeyID: cfg.AWSKMSKeyID, AWSCiphertext: cfg.AWSKMSCiphertext,
			PreviousAWSCiphertext: cfg.PreviousAWSKMSCiphertext,
			AWSAccessKeyID:        cfg.AWSAccessKeyID, AWSSecretAccessKey: cfg.AWSSecretAccessKey, AWSSessionToken: cfg.AWSSessionToken,
		})
		if err != nil {
			return fmt.Errorf("resolve %s key: %w", provider, err)
		}
		cfg.MasterKey, cfg.MasterKeyID = hex.EncodeToString(mat.Active), mat.ActiveID
		cfg.PreviousMasterKey, cfg.PreviousKeyID = "", ""
		if len(mat.Previous) > 0 {
			cfg.PreviousMasterKey, cfg.PreviousKeyID = hex.EncodeToString(mat.Previous), mat.PreviousID
		}
	}
	return cfg.EnsureEphemeralKeys()
}

// MetadataKeyRing loads the active and optional previous keys after key derivation.
func MetadataKeyRing(cfg config.Config) (*crypto.KeyRing, error) {
	kr, err := crypto.NewKeyRing(cfg.MasterKeyID, []byte(cfg.MasterKey))
	if err != nil {
		return nil, err
	}
	if cfg.PreviousMasterKey != "" && cfg.PreviousKeyID != "" {
		_ = kr.AddKey(cfg.PreviousKeyID, []byte(cfg.PreviousMasterKey))
	}
	return kr, nil
}

// OpenMetadata uses the resolved dialect, including demo's explicit SQLite choice.
func OpenMetadata(ctx context.Context, cfg config.Config, migrations fs.FS, kr *crypto.KeyRing) (MetadataStore, error) {
	hmac := []byte(cfg.AuditHMACKey)
	dataOnly := cfg.Role == config.RoleData
	var dir string
	switch strings.ToLower(cfg.StoreDialect) {
	case "postgres", "postgresql":
		dir = "postgres"
		if !dataOnly {
			return postgres.NewStore(ctx, postgres.Options{ConnURL: cfg.PGURL, Schema: cfg.PGSchema, MigrationsFS: migrations, KeyRing: kr, HMACKey: hmac})
		}
		st, err := postgres.NewStore(ctx, postgres.Options{ConnURL: cfg.PGURL, Schema: cfg.PGSchema, MigrationsFS: nil, KeyRing: kr, HMACKey: hmac})
		return finishDataOnlyMetadata(st, err, ctx, migrations, dir, sqldialect.PGDialect{Schema: cfg.PGSchema})
	default:
		dir = "sqlite"
		if !dataOnly {
			return sqlite.NewStore(ctx, cfg.StoreDSN, migrations, kr, hmac)
		}
		st, err := sqlite.NewStore(ctx, cfg.StoreDSN, nil, kr, hmac)
		return finishDataOnlyMetadata(st, err, ctx, migrations, dir, sqldialect.SQLiteDialect{})
	}
}

func finishDataOnlyMetadata(st MetadataStore, openErr error, ctx context.Context, migrations fs.FS, dir string, d sqldialect.Dialect) (MetadataStore, error) {
	if openErr != nil {
		return nil, openErr
	}
	status, err := sqlstore.ReadMigrationStatus(ctx, st.DB(), migrations, dir, d)
	if err != nil || status.MigrationsApplied == 0 {
		_ = st.Close()
		if err != nil {
			return nil, fmt.Errorf("role=data requires a pre-migrated metadata schema (start a role=control or role=all replica to migrate it first): %w", err)
		}
		return nil, fmt.Errorf("role=data requires a pre-migrated metadata schema: no applied migrations found in schema_migrations")
	}
	switch s := st.(type) {
	case *sqlite.Store:
		s.SetMigrationStatus(status)
	case *postgres.Store:
		s.SetMigrationStatus(status)
	}
	return st, nil
}
