package sqlstore

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/andylaijianbo/bastionsql/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/internal/store/sqldialect"
)

type Store struct {
	db            *sql.DB
	readDB        *sql.DB
	dialect       sqldialect.Dialect
	keyRing       *crypto.KeyRing
	hmacKey       []byte
	snapSignKey   []byte
	bus           store.EventBus
	closeDB       bool
	mutSeq        atomic.Uint64
	dataSeq       atomic.Uint64
	catalogSeq    atomic.Uint64
	accessSeq     atomic.Uint64
	dsSeq         atomic.Uint64
	webhookSeq    atomic.Uint64
	roleSeq       atomic.Uint64
	rebindMu      sync.RWMutex
	rebindCache   map[string]string
	auditMu       sync.Mutex
	verifiedSeq   int64
	verifiedHash  string
	verifiedClean bool
}

func New(db *sql.DB, dialect sqldialect.Dialect, keyRing *crypto.KeyRing, hmacKey []byte, bus store.EventBus, closeDB bool) *Store {
	if bus == nil {
		bus = NewEventHub()
	}
	hk := append([]byte(nil), hmacKey...)
	mac := hmac.New(sha256.New, hk)
	_, _ = mac.Write([]byte("snapshot-sign-v1"))
	return &Store{db: db, readDB: db, dialect: dialect, keyRing: keyRing, hmacKey: hk, snapSignKey: mac.Sum(nil), bus: bus, closeDB: closeDB}
}

func (s *Store) SetReadDB(ro *sql.DB) {
	if ro != nil {
		s.readDB = ro
	}
}
func (s *Store) ro() *sql.DB {
	if s.readDB != nil {
		return s.readDB
	}
	return s.db
}
func (s *Store) DB() *sql.DB                    { return s.db }
func (s *Store) Dialect() string                { return s.dialect.Name() }
func (s *Store) Ping(ctx context.Context) error { return s.db.PingContext(ctx) }
func (s *Store) EventBus() store.EventBus       { return s.bus }
func (s *Store) MutationSeq() uint64            { return s.mutSeq.Load() }
func (s *Store) DataMutationSeq() uint64        { return s.dataSeq.Load() }
func (s *Store) CatalogMutationSeq() uint64     { return s.catalogSeq.Load() }
func (s *Store) AccessMutationSeq() uint64      { return s.accessSeq.Load() }
func (s *Store) DatasourceMutationSeq() uint64  { return s.dsSeq.Load() }
func (s *Store) WebhookMutationSeq() uint64     { return s.webhookSeq.Load() }
func (s *Store) RoleMutationSeq() uint64        { return s.roleSeq.Load() }
func (s *Store) Close() error {
	var errs []error
	if s.bus != nil {
		errs = append(errs, s.bus.Close())
	}
	if s.closeDB {
		if s.readDB != nil && s.readDB != s.db {
			errs = append(errs, s.readDB.Close())
		}
		if s.db != nil {
			errs = append(errs, s.db.Close())
		}
	}
	return errors.Join(errs...)
}

func isDataPlaneEvent(evType string) bool {
	return strings.HasPrefix(evType, "datasource.") ||
		strings.HasPrefix(evType, "api.") ||
		strings.HasPrefix(evType, "release.") ||
		strings.HasPrefix(evType, "consumer.") ||
		strings.HasPrefix(evType, "credential.") ||
		strings.HasPrefix(evType, "binding.") ||
		strings.HasPrefix(evType, "snapshot.")
}

func (s *Store) bump(ctx context.Context, evType, apiID, consID, env string) {
	s.bumpEvent(ctx, store.DomainEvent{Type: evType, APIID: apiID, ConsumerID: consID, Environment: env})
}
func (s *Store) bumpEvent(ctx context.Context, event store.DomainEvent) {
	t := event.Type
	s.mutSeq.Add(1)
	if isDataPlaneEvent(t) {
		s.dataSeq.Add(1)
	}
	switch {
	case strings.HasPrefix(t, "snapshot."):
		s.catalogSeq.Add(1)
		s.accessSeq.Add(1)
		s.dsSeq.Add(1)
		s.webhookSeq.Add(1)
		s.roleSeq.Add(1)
	case strings.HasPrefix(t, "datasource."):
		s.dsSeq.Add(1)
		s.catalogSeq.Add(1)
	case strings.HasPrefix(t, "api."), strings.HasPrefix(t, "release."):
		s.catalogSeq.Add(1)
	case strings.HasPrefix(t, "consumer."), strings.HasPrefix(t, "credential."),
		strings.HasPrefix(t, "binding."), strings.HasPrefix(t, "account."),
		strings.HasPrefix(t, "author_token."):
		s.accessSeq.Add(1)
	case strings.HasPrefix(t, "webhook."):
		s.webhookSeq.Add(1)
	case strings.HasPrefix(t, "role."):
		s.roleSeq.Add(1)
	}
	if s.bus != nil {
		event.EmittedAt = time.Now().UTC()
		if err := s.bus.Publish(ctx, event); err != nil {
			slog.Warn("domain event publish failed", "eventType", event.Type, "apiId", event.APIID, "error", err)
		}
	}
}
func (s *Store) execBump(ctx context.Context, evType, apiID, consID, env, q string, args ...any) error {
	_, err := s.db.ExecContext(ctx, s.q(q), args...)
	if err == nil {
		s.bump(ctx, evType, apiID, consID, env)
	}
	return err
}
func (s *Store) q(query string) string {
	if !s.dialect.IsPG() {
		return query
	}
	s.rebindMu.RLock()
	if s.rebindCache != nil {
		if cached, ok := s.rebindCache[query]; ok {
			s.rebindMu.RUnlock()
			return cached
		}
	}
	s.rebindMu.RUnlock()
	rebound := s.dialect.Rebind(query)
	s.rebindMu.Lock()
	if s.rebindCache == nil {
		s.rebindCache = make(map[string]string, 64)
	}
	if len(s.rebindCache) < 512 {
		s.rebindCache[query] = rebound
	}
	s.rebindMu.Unlock()
	return rebound
}
func (s *Store) qDynamic(query string) string {
	if !s.dialect.IsPG() {
		return query
	}
	return s.dialect.Rebind(query)
}
func (s *Store) jsonCast(ph string) string {
	if s.dialect.IsPG() {
		return ph + "::jsonb"
	}
	return ph
}
func (s *Store) textCast(c string) string {
	if s.dialect.IsPG() {
		return c + "::text"
	}
	return c
}
func (s *Store) timeArg(t time.Time) any {
	if s.dialect.IsPG() {
		return t.UTC()
	}
	return t.UTC().Format(store.StorageTimeFmt)
}
func (s *Store) nullTimeArg(t *time.Time) any {
	if t == nil {
		return nil
	}
	return s.timeArg(*t)
}
func nullStr(v string) any {
	if v == "" {
		return nil
	}
	return v
}
func defStr(v, fb string) string {
	if v == "" {
		return fb
	}
	return v
}
func marshalSlice(in []string) (string, error) {
	if in == nil {
		return "[]", nil
	}
	b, err := json.Marshal(in)
	return string(b), err
}

type rowScanner interface{ Scan(...any) error }

func queryOne[T any](ctx context.Context, db *sql.DB, q string, scan func(rowScanner) (T, error), args ...any) (*T, error) {
	v, err := scan(db.QueryRowContext(ctx, q, args...))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &v, nil
}
func queryAll[T any](ctx context.Context, db *sql.DB, q string, scan func(rowScanner) (T, error), args ...any) ([]T, error) {
	rows, err := db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []T
	for rows.Next() {
		item, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

type flexTime struct {
	T              time.Time
	Valid, Invalid bool
}

func (ft *flexTime) Scan(src any) error {
	ft.T, ft.Valid, ft.Invalid = store.ParseTime(src)
	return nil
}
func (ft flexTime) Ptr() *time.Time {
	if !ft.Valid {
		return nil
	}
	t := ft.T
	return &t
}
