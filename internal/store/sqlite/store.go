package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqldialect"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlstore"
	_ "modernc.org/sqlite"
)

type MemoryEventBus struct{ *sqlstore.EventHub }
type Store struct {
	*sqlstore.Store
	migStatus store.MigrationStatus
}

func (s *Store) MigrationStatus() store.MigrationStatus { return s.migStatus }

// SetMigrationStatus records the observed schema state for replicas that do not run migrations.
func (s *Store) SetMigrationStatus(st store.MigrationStatus) { s.migStatus = st }

func NewMemoryEventBus() *MemoryEventBus { return &MemoryEventBus{EventHub: sqlstore.NewEventHub()} }
func (b *MemoryEventBus) Publish(_ context.Context, ev store.DomainEvent) error {
	b.Dispatch(ev)
	return nil
}

func OpenMemory(ctx context.Context, name string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", fmt.Sprintf("file:%s?mode=memory&cache=shared", url.QueryEscape(name)))
	if err != nil {
		return nil, fmt.Errorf("open sqlite memory db: %w", err)
	}
	db.SetMaxOpenConns(1)
	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("ping sqlite memory db: %w", err)
	}
	return db, nil
}

func Migrate(ctx context.Context, db *sql.DB, migrationsFS fs.FS) (store.MigrationStatus, error) {
	if db != nil {
		_, _ = db.ExecContext(ctx, `PRAGMA foreign_keys = ON;`)
	}
	return sqlstore.Migrate(ctx, db, migrationsFS, "sqlite", sqldialect.SQLiteDialect{})
}

func NewStore(ctx context.Context, dsn string, migrationsFS fs.FS, keyRing *crypto.KeyRing, hmacKey []byte) (*Store, error) {
	if keyRing == nil || len(hmacKey) == 0 {
		return nil, errors.New("keyRing and hmacKey are required")
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite store: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetConnMaxLifetime(0)
	pragmas := `PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -64000;`
	isFile := !strings.Contains(dsn, ":memory:") && !strings.Contains(dsn, "mode=memory")
	if isFile {
		pragmas = `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; ` + pragmas
	}
	if _, err := db.ExecContext(ctx, pragmas); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("configure sqlite pragmas: %w", err)
	}
	var migStatus store.MigrationStatus
	if migrationsFS != nil {
		if migStatus, err = Migrate(ctx, db, migrationsFS); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("migrate sqlite store: %w", err)
		}
	}
	base := sqlstore.New(db, sqldialect.SQLiteDialect{}, keyRing, hmacKey, NewMemoryEventBus(), true)
	if isFile {
		roDSN := dsn
		if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(dsn)), "file:") {
			if abs, aErr := filepath.Abs(dsn); aErr == nil {
				roDSN = "file:" + filepath.ToSlash(abs) + "?mode=ro"
			} else {
				roDSN = "file:" + filepath.ToSlash(dsn) + "?mode=ro"
			}
		} else if u, uErr := url.Parse(dsn); uErr == nil {
			q := u.Query()
			q.Set("mode", "ro")
			u.RawQuery = q.Encode()
			roDSN = u.String()
		}
		if u, uErr := url.Parse(roDSN); uErr == nil {
			q := u.Query()
			q.Set("mode", "ro")
			q.Add("_pragma", "busy_timeout(5000)")
			q.Add("_pragma", "query_only(1)")
			q.Add("_pragma", "temp_store(MEMORY)")
			q.Add("_pragma", "cache_size(-32000)")
			u.RawQuery = q.Encode()
			roDSN = u.String()
		}
		if roDB, rErr := sql.Open("sqlite", roDSN); rErr == nil {
			roDB.SetMaxOpenConns(min(max(runtime.NumCPU(), 2), 8))
			roDB.SetConnMaxLifetime(0)
			if pErr := roDB.PingContext(ctx); pErr == nil {
				base.SetReadDB(roDB)
			} else {
				_ = roDB.Close()
			}
		}
	}
	return &Store{Store: base, migStatus: migStatus}, nil
}
