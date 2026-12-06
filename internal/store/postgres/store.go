package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var validSchemaRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,62}$`)

// MigrationStatus reports applied PostgreSQL migrations.
type MigrationStatus struct {
	Dialect           string `json:"dialect"`
	MigrationsApplied int    `json:"migrationsApplied"`
	LatestVersion     string `json:"latestVersion"`
}

// Store implements store.Store over PostgreSQL 16 (pgxpool + LISTEN/NOTIFY).
type Store struct {
	pool    *pgxpool.Pool
	schema  string
	keyRing *crypto.KeyRing
	hmacKey []byte
	bus     *NotifyEventBus
}

// Options configures a PostgreSQL 16 Store.
type Options struct {
	ConnURL      string
	Schema       string
	MaxConns     int32
	MigrationsFS fs.FS
	KeyRing      *crypto.KeyRing
	HMACKey      []byte
}

// NewStore connects to PostgreSQL 16, applies embedded postgres/*.sql migrations, and starts LISTEN/NOTIFY.
func NewStore(ctx context.Context, opts Options) (*Store, error) {
	if opts.KeyRing == nil {
		return nil, errors.New("keyRing is required")
	}
	if len(opts.HMACKey) == 0 {
		return nil, errors.New("hmacKey is required")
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
	}
	if opts.Schema != "" {
		schema := opts.Schema
		cfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
			_, err := conn.Exec(ctx, fmt.Sprintf(`SET search_path TO "%s", public`, schema))
			return err
		}
	}

	// Ensure schema exists before pool connections run AfterConnect search_path if needed.
	if opts.Schema != "" {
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

	if opts.MigrationsFS != nil {
		if _, err := Migrate(ctx, pool, opts.MigrationsFS); err != nil {
			pool.Close()
			return nil, fmt.Errorf("migrate postgres: %w", err)
		}
	}

	bus := NewNotifyEventBus(ctx, pool)
	return &Store{
		pool:    pool,
		schema:  opts.Schema,
		keyRing: opts.KeyRing,
		hmacKey: append([]byte(nil), opts.HMACKey...),
		bus:     bus,
	}, nil
}

// Migrate applies embedded postgres/*.sql scripts inside a single advisory-locked migration pass.
func Migrate(ctx context.Context, pool *pgxpool.Pool, migrationsFS fs.FS) (MigrationStatus, error) {
	status := MigrationStatus{Dialect: "postgresql"}
	if _, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version TEXT PRIMARY KEY,
			applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		)
	`); err != nil {
		return status, err
	}

	entries, err := fs.ReadDir(migrationsFS, "postgres")
	if err != nil {
		return status, fmt.Errorf("read embedded postgres migrations: %w", err)
	}
	var files []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			files = append(files, e.Name())
		}
	}
	sort.Strings(files)

	tx, err := pool.Begin(ctx)
	if err != nil {
		return status, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(78421001)`); err != nil {
		return status, err
	}

	applied := make(map[string]bool)
	rows, err := tx.Query(ctx, `SELECT version FROM schema_migrations`)
	if err != nil {
		return status, err
	}
	for rows.Next() {
		var ver string
		if err := rows.Scan(&ver); err != nil {
			rows.Close()
			return status, err
		}
		applied[ver] = true
	}
	rows.Close()

	for _, f := range files {
		ver := strings.TrimSuffix(f, ".sql")
		status.LatestVersion = ver
		if applied[ver] {
			status.MigrationsApplied++
			continue
		}
		sqlBytes, err := fs.ReadFile(migrationsFS, path.Join("postgres", f))
		if err != nil {
			return status, err
		}
		if _, err := tx.Exec(ctx, string(sqlBytes)); err != nil {
			return status, fmt.Errorf("execute pg migration %q: %w", ver, err)
		}
		if _, err := tx.Exec(ctx, `INSERT INTO schema_migrations (version) VALUES ($1)`, ver); err != nil {
			return status, err
		}
		status.MigrationsApplied++
	}

	if err := tx.Commit(ctx); err != nil {
		return status, err
	}
	return status, nil
}

func (s *Store) Dialect() string              { return "postgresql" }
func (s *Store) Ping(ctx context.Context) error { return s.pool.Ping(ctx) }
func (s *Store) EventBus() store.EventBus       { return s.bus }
func (s *Store) Pool() *pgxpool.Pool            { return s.pool }
func (s *Store) Close() error {
	_ = s.bus.Close()
	s.pool.Close()
	return nil
}

func (s *Store) UpsertDatasource(ctx context.Context, rec store.DatasourceRecord, conn store.DatasourceConnection) error {
	rawConn, err := json.Marshal(conn)
	if err != nil {
		return err
	}
	sealed, err := s.keyRing.Encrypt(rawConn)
	if err != nil {
		return err
	}
	if rec.Environment == "" {
		rec.Environment = "prod"
	}
	if rec.Status == "" {
		rec.Status = "unknown"
	}
	_, err = s.pool.Exec(ctx, `
		INSERT INTO datasources (id, name, dialect, environment, encrypted_connection, status, owner_team)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
		ON CONFLICT (id) DO UPDATE SET
			name = EXCLUDED.name,
			status = EXCLUDED.status,
			encrypted_connection = EXCLUDED.encrypted_connection,
			owner_team = EXCLUDED.owner_team,
			updated_at = NOW()
	`, rec.ID, rec.Name, rec.Dialect, rec.Environment, sealed, rec.Status, nullIfEmpty(rec.OwnerTeam))
	return err
}

func (s *Store) GetDatasource(ctx context.Context, id string) (*store.DatasourceRecord, *store.DatasourceConnection, error) {
	var rec store.DatasourceRecord
	var enc string
	var ownerTeam *string
	err := s.pool.QueryRow(ctx, `
		SELECT id, name, dialect, environment, encrypted_connection, status, owner_team, created_at, updated_at
		FROM datasources WHERE id = $1
	`, id).Scan(&rec.ID, &rec.Name, &rec.Dialect, &rec.Environment, &enc, &rec.Status, &ownerTeam, &rec.CreatedAt, &rec.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	if ownerTeam != nil {
		rec.OwnerTeam = *ownerTeam
	}
	plain, _, err := s.keyRing.Decrypt(enc)
	if err != nil {
		return nil, nil, fmt.Errorf("decrypt datasource %q: %w", id, err)
	}
	var conn store.DatasourceConnection
	if err := json.Unmarshal(plain, &conn); err != nil {
		return nil, nil, err
	}
	return &rec, &conn, nil
}

func (s *Store) ListDatasources(ctx context.Context) ([]store.DatasourceRecord, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, name, dialect, environment, status, owner_team, created_at, updated_at
		FROM datasources ORDER BY id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []store.DatasourceRecord
	for rows.Next() {
		var rec store.DatasourceRecord
		var ownerTeam *string
		if err := rows.Scan(&rec.ID, &rec.Name, &rec.Dialect, &rec.Environment, &rec.Status, &ownerTeam, &rec.CreatedAt, &rec.UpdatedAt); err != nil {
			return nil, err
		}
		if ownerTeam != nil {
			rec.OwnerTeam = *ownerTeam
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

func (s *Store) UpsertAPI(ctx context.Context, api store.APIRecord) error {
	if api.AcceptanceCases == "" {
		api.AcceptanceCases = "[]"
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO apis (id, name, owner_team, owner_id, active_release_no, acceptance_cases_json)
		VALUES ($1, $2, $3, $4, $5, $6::jsonb)
		ON CONFLICT (id) DO UPDATE SET
			name = EXCLUDED.name,
			owner_team = EXCLUDED.owner_team,
			owner_id = EXCLUDED.owner_id,
			active_release_no = EXCLUDED.active_release_no,
			acceptance_cases_json = EXCLUDED.acceptance_cases_json,
			updated_at = NOW()
	`, api.ID, api.Name, nullIfEmpty(api.OwnerTeam), nullIfEmpty(api.OwnerID), api.ActiveReleaseNo, api.AcceptanceCases)
	return err
}

func (s *Store) GetAPI(ctx context.Context, id string) (*store.APIRecord, error) {
	var rec store.APIRecord
	var ownerTeam, ownerID *string
	err := s.pool.QueryRow(ctx, `
		SELECT id, name, owner_team, owner_id, active_release_no, acceptance_cases_json::text, created_at, updated_at
		FROM apis WHERE id = $1
	`, id).Scan(&rec.ID, &rec.Name, &ownerTeam, &ownerID, &rec.ActiveReleaseNo, &rec.AcceptanceCases, &rec.CreatedAt, &rec.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if ownerTeam != nil {
		rec.OwnerTeam = *ownerTeam
	}
	if ownerID != nil {
		rec.OwnerID = *ownerID
	}
	return &rec, nil
}

func (s *Store) CreateRelease(ctx context.Context, rel store.ReleaseRecord) error {
	if rel.Environment == "" {
		rel.Environment = "prod"
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO releases (api_id, release_no, environment, candidate_id, definition_json, definition_hash, created_by)
		VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
	`, rel.APIID, rel.ReleaseNo, rel.Environment, nullIfEmpty(rel.CandidateID), string(rel.DefinitionJSON), rel.DefinitionHash, rel.CreatedBy)
	return err
}

func (s *Store) GetActiveRelease(ctx context.Context, apiID, env string) (*store.ReleaseRecord, error) {
	if env == "" {
		env = "prod"
	}
	var rel store.ReleaseRecord
	var candID *string
	var defText string
	err := s.pool.QueryRow(ctx, `
		SELECT api_id, release_no, environment, candidate_id, definition_json::text, definition_hash, created_by, created_at
		FROM releases
		WHERE api_id = $1 AND environment = $2
		ORDER BY release_no DESC LIMIT 1
	`, apiID, env).Scan(&rel.APIID, &rel.ReleaseNo, &rel.Environment, &candID, &defText, &rel.DefinitionHash, &rel.CreatedBy, &rel.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if candID != nil {
		rel.CandidateID = *candID
	}
	rel.DefinitionJSON = json.RawMessage(defText)
	return &rel, nil
}

func (s *Store) AppendAudit(ctx context.Context, ev audit.Event) (audit.Event, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ev, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Serialize audit chain appends across instances using a transaction advisory lock.
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(78421002)`); err != nil {
		return ev, err
	}

	var lastSeq int64
	var prevHash string
	err = tx.QueryRow(ctx, `SELECT seq, event_hash FROM audit_events ORDER BY seq DESC LIMIT 1`).Scan(&lastSeq, &prevHash)
	if errors.Is(err, pgx.ErrNoRows) {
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

	if _, err := tx.Exec(ctx, `
		INSERT INTO audit_events (seq, event_id, actor_id, action, resource_type, resource_id, summary, metadata_json, prev_hash, event_hash, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::timestamptz)
	`, ev.Seq, ev.EventID, ev.ActorID, ev.Action, ev.ResourceType, ev.ResourceID, ev.Summary, ev.MetadataJSON, ev.PrevHash, ev.EventHash, ev.CreatedAt); err != nil {
		return ev, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ev, err
	}
	return ev, nil
}

func (s *Store) ListAuditEvents(ctx context.Context, limit int) ([]audit.Event, error) {
	q := `SELECT seq, event_id, actor_id, action, resource_type, resource_id, summary, metadata_json::text, prev_hash, event_hash, created_at FROM audit_events ORDER BY seq ASC`
	var rows pgx.Rows
	var err error
	if limit > 0 {
		q += ` LIMIT $1`
		rows, err = s.pool.Query(ctx, q, limit)
	} else {
		rows, err = s.pool.Query(ctx, q)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []audit.Event
	for rows.Next() {
		var ev audit.Event
		var ts time.Time
		if err := rows.Scan(&ev.Seq, &ev.EventID, &ev.ActorID, &ev.Action, &ev.ResourceType, &ev.ResourceID, &ev.Summary, &ev.MetadataJSON, &ev.PrevHash, &ev.EventHash, &ts); err != nil {
			return nil, err
		}
		ev.CreatedAt = ts.UTC().Format(audit.TimestampFormat)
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

func nullIfEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}
