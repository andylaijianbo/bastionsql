package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"sync"
	"time"

	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	_ "modernc.org/sqlite"
)

// MemoryEventBus is an in-process pub/sub EventBus for single-node SQLite deployments.
type MemoryEventBus struct {
	mu   sync.RWMutex
	subs map[chan store.DomainEvent]struct{}
}

func NewMemoryEventBus() *MemoryEventBus {
	return &MemoryEventBus{
		subs: make(map[chan store.DomainEvent]struct{}),
	}
}

func (b *MemoryEventBus) Publish(_ context.Context, ev store.DomainEvent) error {
	if ev.EmittedAt.IsZero() {
		ev.EmittedAt = time.Now().UTC()
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	for ch := range b.subs {
		select {
		case ch <- ev:
		default:
		}
	}
	return nil
}

func (b *MemoryEventBus) Subscribe(ctx context.Context) (<-chan store.DomainEvent, error) {
	ch := make(chan store.DomainEvent, 64)
	b.mu.Lock()
	b.subs[ch] = struct{}{}
	b.mu.Unlock()

	go func() {
		<-ctx.Done()
		b.mu.Lock()
		delete(b.subs, ch)
		close(ch)
		b.mu.Unlock()
	}()
	return ch, nil
}

func (b *MemoryEventBus) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	for ch := range b.subs {
		delete(b.subs, ch)
		close(ch)
	}
	return nil
}

// Store implements store.Store backed by modernc.org/sqlite.
type Store struct {
	db      *sql.DB
	keyRing *crypto.KeyRing
	hmacKey []byte
	bus     *MemoryEventBus
	auditMu sync.Mutex
}

// NewStore opens a SQLite database (file path or ":memory:" / DSN), applies embedded migrations,
// and wraps datasource secrets with keyRing + audit events with hmacKey.
func NewStore(ctx context.Context, dsn string, migrationsFS fs.FS, keyRing *crypto.KeyRing, hmacKey []byte) (*Store, error) {
	if keyRing == nil {
		return nil, errors.New("keyRing is required")
	}
	if len(hmacKey) == 0 {
		return nil, errors.New("hmacKey is required")
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite store: %w", err)
	}
	db.SetMaxOpenConns(1)
	if _, err := db.ExecContext(ctx, `PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;`); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("configure sqlite pragmas: %w", err)
	}
	if _, err := Migrate(ctx, db, migrationsFS); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("migrate sqlite store: %w", err)
	}

	return &Store{
		db:      db,
		keyRing: keyRing,
		hmacKey: append([]byte(nil), hmacKey...),
		bus:     NewMemoryEventBus(),
	}, nil
}

func (s *Store) Dialect() string              { return "sqlite" }
func (s *Store) Ping(ctx context.Context) error { return s.db.PingContext(ctx) }
func (s *Store) EventBus() store.EventBus       { return s.bus }
func (s *Store) Close() error {
	_ = s.bus.Close()
	return s.db.Close()
}

func (s *Store) UpsertDatasource(ctx context.Context, rec store.DatasourceRecord, conn store.DatasourceConnection) error {
	rawConn, err := json.Marshal(conn)
	if err != nil {
		return fmt.Errorf("marshal datasource connection: %w", err)
	}
	sealed, err := s.keyRing.Encrypt(rawConn)
	if err != nil {
		return fmt.Errorf("encrypt datasource connection: %w", err)
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if rec.Environment == "" {
		rec.Environment = "prod"
	}
	if rec.Status == "" {
		rec.Status = "unknown"
	}
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO datasources (id, name, dialect, environment, encrypted_connection, status, owner_team, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = excluded.name,
			status = excluded.status,
			encrypted_connection = excluded.encrypted_connection,
			owner_team = excluded.owner_team,
			updated_at = excluded.updated_at
	`, rec.ID, rec.Name, rec.Dialect, rec.Environment, sealed, rec.Status, rec.OwnerTeam, now, now)
	return err
}

func (s *Store) GetDatasource(ctx context.Context, id string) (*store.DatasourceRecord, *store.DatasourceConnection, error) {
	var rec store.DatasourceRecord
	var enc, createdStr, updatedStr string
	var ownerTeam sql.NullString
	err := s.db.QueryRowContext(ctx, `
		SELECT id, name, dialect, environment, encrypted_connection, status, owner_team, created_at, updated_at
		FROM datasources WHERE id = ?
	`, id).Scan(&rec.ID, &rec.Name, &rec.Dialect, &rec.Environment, &enc, &rec.Status, &ownerTeam, &createdStr, &updatedStr)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	rec.OwnerTeam = ownerTeam.String
	rec.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	rec.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedStr)

	plain, _, err := s.keyRing.Decrypt(enc)
	if err != nil {
		return nil, nil, fmt.Errorf("decrypt datasource %q: %w", id, err)
	}
	var conn store.DatasourceConnection
	if err := json.Unmarshal(plain, &conn); err != nil {
		return nil, nil, fmt.Errorf("unmarshal datasource %q connection: %w", id, err)
	}
	return &rec, &conn, nil
}

func (s *Store) ListDatasources(ctx context.Context) ([]store.DatasourceRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, name, dialect, environment, status, owner_team, created_at, updated_at
		FROM datasources ORDER BY id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []store.DatasourceRecord
	for rows.Next() {
		var rec store.DatasourceRecord
		var ownerTeam sql.NullString
		var createdStr, updatedStr string
		if err := rows.Scan(&rec.ID, &rec.Name, &rec.Dialect, &rec.Environment, &rec.Status, &ownerTeam, &createdStr, &updatedStr); err != nil {
			return nil, err
		}
		rec.OwnerTeam = ownerTeam.String
		rec.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
		rec.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedStr)
		out = append(out, rec)
	}
	return out, rows.Err()
}

func (s *Store) UpsertAPI(ctx context.Context, api store.APIRecord) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if api.AcceptanceCases == "" {
		api.AcceptanceCases = "[]"
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO apis (id, name, owner_team, owner_id, active_release_no, acceptance_cases_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = excluded.name,
			owner_team = excluded.owner_team,
			owner_id = excluded.owner_id,
			active_release_no = excluded.active_release_no,
			acceptance_cases_json = excluded.acceptance_cases_json,
			updated_at = excluded.updated_at
	`, api.ID, api.Name, api.OwnerTeam, api.OwnerID, api.ActiveReleaseNo, api.AcceptanceCases, now, now)
	return err
}

func (s *Store) GetAPI(ctx context.Context, id string) (*store.APIRecord, error) {
	var rec store.APIRecord
	var ownerTeam, ownerID sql.NullString
	var createdStr, updatedStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT id, name, owner_team, owner_id, active_release_no, acceptance_cases_json, created_at, updated_at
		FROM apis WHERE id = ?
	`, id).Scan(&rec.ID, &rec.Name, &ownerTeam, &ownerID, &rec.ActiveReleaseNo, &rec.AcceptanceCases, &createdStr, &updatedStr)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	rec.OwnerTeam = ownerTeam.String
	rec.OwnerID = ownerID.String
	rec.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	rec.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedStr)
	return &rec, nil
}

func (s *Store) CreateRelease(ctx context.Context, rel store.ReleaseRecord) error {
	if rel.Environment == "" {
		rel.Environment = "prod"
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO releases (api_id, release_no, environment, candidate_id, definition_json, definition_hash, created_by, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, rel.APIID, rel.ReleaseNo, rel.Environment, rel.CandidateID, string(rel.DefinitionJSON), rel.DefinitionHash, rel.CreatedBy, now)
	return err
}

func (s *Store) GetActiveRelease(ctx context.Context, apiID, env string) (*store.ReleaseRecord, error) {
	if env == "" {
		env = "prod"
	}
	var rel store.ReleaseRecord
	var candID sql.NullString
	var defStr, createdStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT api_id, release_no, environment, candidate_id, definition_json, definition_hash, created_by, created_at
		FROM releases
		WHERE api_id = ? AND environment = ?
		ORDER BY release_no DESC LIMIT 1
	`, apiID, env).Scan(&rel.APIID, &rel.ReleaseNo, &rel.Environment, &candID, &defStr, &rel.DefinitionHash, &rel.CreatedBy, &createdStr)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	rel.CandidateID = candID.String
	rel.DefinitionJSON = json.RawMessage(defStr)
	rel.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	return &rel, nil
}

func (s *Store) AppendAudit(ctx context.Context, ev audit.Event) (audit.Event, error) {
	s.auditMu.Lock()
	defer s.auditMu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return ev, err
	}
	defer func() { _ = tx.Rollback() }()

	var lastSeq int64
	var prevHash string
	err = tx.QueryRowContext(ctx, `SELECT seq, event_hash FROM audit_events ORDER BY seq DESC LIMIT 1`).Scan(&lastSeq, &prevHash)
	if errors.Is(err, sql.ErrNoRows) {
		lastSeq = 0
		prevHash = audit.GenesisHash
	} else if err != nil {
		return ev, err
	}

	ev.Seq = lastSeq + 1
	ev.PrevHash = prevHash
	if ev.CreatedAt == "" {
		ev.CreatedAt = time.Now().UTC().Format(audit.TimestampFormat)
	} else if ts, err := time.Parse(time.RFC3339Nano, ev.CreatedAt); err == nil {
		ev.CreatedAt = ts.UTC().Format(audit.TimestampFormat)
	}
	if ev.MetadataJSON == "" {
		ev.MetadataJSON = "{}"
	}
	evHash, err := audit.ComputeEventHash(ev, s.hmacKey)
	if err != nil {
		return ev, err
	}
	ev.EventHash = evHash

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO audit_events (seq, event_id, actor_id, action, resource_type, resource_id, summary, metadata_json, prev_hash, event_hash, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, ev.Seq, ev.EventID, ev.ActorID, ev.Action, ev.ResourceType, ev.ResourceID, ev.Summary, ev.MetadataJSON, ev.PrevHash, ev.EventHash, ev.CreatedAt); err != nil {
		return ev, err
	}
	if err := tx.Commit(); err != nil {
		return ev, err
	}
	return ev, nil
}

func (s *Store) ListAuditEvents(ctx context.Context, limit int) ([]audit.Event, error) {
	q := `SELECT seq, event_id, actor_id, action, resource_type, resource_id, summary, metadata_json, prev_hash, event_hash, created_at FROM audit_events ORDER BY seq ASC`
	var rows *sql.Rows
	var err error
	if limit > 0 {
		q += ` LIMIT ?`
		rows, err = s.db.QueryContext(ctx, q, limit)
	} else {
		rows, err = s.db.QueryContext(ctx, q)
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []audit.Event
	for rows.Next() {
		var ev audit.Event
		if err := rows.Scan(&ev.Seq, &ev.EventID, &ev.ActorID, &ev.Action, &ev.ResourceType, &ev.ResourceID, &ev.Summary, &ev.MetadataJSON, &ev.PrevHash, &ev.EventHash, &ev.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, ev)
	}
	return out, rows.Err()
}

func (s *Store) VerifyAuditChain(ctx context.Context) error {
	events, err := s.ListAuditEvents(ctx, 0)
	if err != nil {
		return err
	}
	return audit.VerifyChain(events, s.hmacKey)
}
