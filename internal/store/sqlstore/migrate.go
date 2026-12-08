package sqlstore

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/bastionsql/bastionsql/internal/store"
)

type MigrationStatus struct {
	Dialect           string `json:"dialect"`
	MigrationsApplied int    `json:"migrationsApplied"`
	LatestVersion     string `json:"latestVersion"`
}

type EventHub struct {
	mu      sync.RWMutex
	subs    map[chan store.DomainEvent]struct{}
	closed  bool
	closeCh chan struct{}
}

func NewEventHub() *EventHub {
	return &EventHub{subs: make(map[chan store.DomainEvent]struct{}), closeCh: make(chan struct{})}
}

func (h *EventHub) Publish(_ context.Context, ev store.DomainEvent) error { h.Dispatch(ev); return nil }
func (h *EventHub) Dispatch(ev store.DomainEvent) {
	if ev.EmittedAt.IsZero() {
		ev.EmittedAt = time.Now().UTC()
	}
	ev.EnsureID()
	h.mu.RLock()
	defer h.mu.RUnlock()
	if h.closed {
		return
	}
	for ch := range h.subs {
		select {
		case ch <- ev:
		default:
		}
	}
}
func (h *EventHub) Subscribe(ctx context.Context) (<-chan store.DomainEvent, error) {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return nil, errors.New("event bus is closed")
	}
	ch := make(chan store.DomainEvent, 64)
	h.subs[ch] = struct{}{}
	closeCh := h.closeCh
	h.mu.Unlock()
	go func() {
		select {
		case <-ctx.Done():
		case <-closeCh:
		}
		h.mu.Lock()
		if _, ok := h.subs[ch]; ok {
			delete(h.subs, ch)
			close(ch)
		}
		h.mu.Unlock()
	}()
	return ch, nil
}
func (h *EventHub) Close() error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.closed {
		h.closed = true
		if h.closeCh != nil {
			close(h.closeCh)
		}
		for ch := range h.subs {
			delete(h.subs, ch)
			close(ch)
		}
	}
	return nil
}

func Migrate(ctx context.Context, db *sql.DB, migrationsFS fs.FS, dir string, d Dialect) (MigrationStatus, error) {
	status := MigrationStatus{Dialect: d.Name()}
	if db == nil || migrationsFS == nil {
		return status, errors.New("db and migrations filesystem are required")
	}
	entries, err := fs.ReadDir(migrationsFS, dir)
	if err != nil {
		return status, fmt.Errorf("read embedded %s migrations: %w", dir, err)
	}
	var files []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			files = append(files, e.Name())
		}
	}
	sort.Strings(files)
	tx, err := d.BeginWriteTx(ctx, db)
	if err != nil {
		return status, err
	}
	defer func() { _ = tx.Rollback() }()
	if err := d.MigrationLock(ctx, tx); err != nil {
		return status, err
	}
	ddl := `CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`
	if d.IsPG() {
		ddl = `CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`
	}
	if _, err := tx.ExecContext(ctx, ddl); err != nil {
		return status, err
	}
	applied := make(map[string]bool)
	rows, err := tx.QueryContext(ctx, `SELECT version FROM schema_migrations`)
	if err != nil {
		return status, err
	}
	for rows.Next() {
		var ver string
		if err := rows.Scan(&ver); err != nil {
			_ = rows.Close()
			return status, err
		}
		applied[ver] = true
	}
	_ = rows.Close()
	insQ := d.Rebind(`INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)`)
	for _, f := range files {
		ver := strings.TrimSuffix(f, ".sql")
		status.LatestVersion = ver
		if applied[ver] {
			status.MigrationsApplied++
			continue
		}
		sqlBytes, err := fs.ReadFile(migrationsFS, path.Join(dir, f))
		if err != nil {
			return status, err
		}
		if _, err := tx.ExecContext(ctx, string(sqlBytes)); err != nil {
			return status, fmt.Errorf("execute %s migration %q: %w", d.Name(), ver, err)
		}
		if d.IsPG() {
			_, err = tx.ExecContext(ctx, `INSERT INTO schema_migrations (version) VALUES ($1)`, ver)
		} else {
			_, err = tx.ExecContext(ctx, insQ, ver, time.Now().UTC().Format(StorageTimeFmt))
		}
		if err != nil {
			return status, err
		}
		status.MigrationsApplied++
	}
	return status, tx.Commit()
}
