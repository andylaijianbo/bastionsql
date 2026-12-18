package app

import (
	"context"
	"database/sql"
	"io/fs"
	"strings"

	"github.com/bastionsql/bastionsql/internal/config"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	"github.com/bastionsql/bastionsql/internal/store/postgres"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
)

// MetadataStore exposes startup capabilities only to the composition layer.
type MetadataStore interface {
	store.Store
	DB() *sql.DB
	MigrationStatus() store.MigrationStatus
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
	switch strings.ToLower(cfg.StoreDialect) {
	case "postgres", "postgresql":
		return postgres.NewStore(ctx, postgres.Options{ConnURL: cfg.PGURL, Schema: cfg.PGSchema, MigrationsFS: migrations, KeyRing: kr, HMACKey: hmac})
	default:
		return sqlite.NewStore(ctx, cfg.StoreDSN, migrations, kr, hmac)
	}
}
