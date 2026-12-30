package postgres

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"regexp"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqldialect"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlstore"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
)

var validSchemaRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,62}$`)

type Store struct {
	*sqlstore.Store
	pool      *pgxpool.Pool
	sqlDB     *sql.DB
	schema    string
	migStatus store.MigrationStatus
}
type Options struct {
	ConnURL, Schema string
	MaxConns        int32
	MigrationsFS    fs.FS
	KeyRing         *crypto.KeyRing
	HMACKey         []byte
}

func NewStore(ctx context.Context, opts Options) (*Store, error) {
	if opts.KeyRing == nil || len(opts.HMACKey) == 0 {
		return nil, errors.New("keyRing and hmacKey are required")
	}
	if opts.Schema != "" && !validSchemaRe.MatchString(opts.Schema) {
		return nil, fmt.Errorf("invalid postgres schema name %q", opts.Schema)
	}
	cfg, err := pgxpool.ParseConfig(opts.ConnURL)
	if err != nil {
		return nil, fmt.Errorf("parse pg url: %w", err)
	}
	if opts.MaxConns > 0 {
		cfg.MaxConns = opts.MaxConns
	} else if cfg.MaxConns < 8 {
		cfg.MaxConns = 16
	}
	cfg.MinConns, cfg.MaxConnLifetime, cfg.MaxConnIdleTime, cfg.HealthCheckPeriod = 2, 30*time.Minute, 5*time.Minute, 30*time.Second
	if opts.Schema != "" {
		schema := opts.Schema
		cfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
			_, err := conn.Exec(ctx, fmt.Sprintf(`SET search_path TO "%s", public`, schema))
			return err
		}
		initConn, err := pgx.Connect(ctx, opts.ConnURL)
		if err != nil {
			return nil, fmt.Errorf("connect pg for schema setup: %w", err)
		}
		_, execErr := initConn.Exec(ctx, fmt.Sprintf(`CREATE SCHEMA IF NOT EXISTS "%s"`, opts.Schema))
		_ = initConn.Close(ctx)
		if execErr != nil {
			return nil, fmt.Errorf("create schema %q: %w", opts.Schema, execErr)
		}
	}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("create pgx pool: %w", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("ping postgres: %w", err)
	}
	sqlDB := stdlib.OpenDBFromPool(pool)
	var migStatus store.MigrationStatus
	if opts.MigrationsFS != nil {
		var mErr error
		if migStatus, mErr = sqlstore.Migrate(ctx, sqlDB, opts.MigrationsFS, "postgres", sqldialect.PGDialect{Schema: opts.Schema}); mErr != nil {
			_ = sqlDB.Close()
			pool.Close()
			return nil, fmt.Errorf("migrate postgres: %w", mErr)
		}
	}
	return &Store{Store: sqlstore.New(sqlDB, sqldialect.PGDialect{Schema: opts.Schema}, opts.KeyRing, opts.HMACKey, NewNotifyEventBus(ctx, pool, opts.Schema), false), pool: pool, sqlDB: sqlDB, schema: opts.Schema, migStatus: migStatus}, nil
}

func (s *Store) MigrationStatus() store.MigrationStatus { return s.migStatus }

// SetMigrationStatus records the observed schema state for replicas that do not run migrations.
func (s *Store) SetMigrationStatus(st store.MigrationStatus) { s.migStatus = st }

func Migrate(ctx context.Context, pool *pgxpool.Pool, migrationsFS fs.FS) (store.MigrationStatus, error) {
	db := stdlib.OpenDBFromPool(pool)
	defer func() { _ = db.Close() }()
	return sqlstore.Migrate(ctx, db, migrationsFS, "postgres", sqldialect.PGDialect{})
}
func (s *Store) Pool() *pgxpool.Pool { return s.pool }
func (s *Store) Close() error {
	err := s.Store.Close()
	if s.sqlDB != nil {
		_ = s.sqlDB.Close()
	}
	if s.pool != nil {
		s.pool.Close()
	}
	return err
}
