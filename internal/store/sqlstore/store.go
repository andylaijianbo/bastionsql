package sqlstore

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
)

const StorageTimeFmt = "2006-01-02T15:04:05.000000000Z"

type Dialect interface {
	Name() string
	IsPG() bool
	Rebind(query string) string
	BeginWriteTx(ctx context.Context, db *sql.DB) (*sql.Tx, error)
	MigrationLock(ctx context.Context, tx *sql.Tx) error
	AuditLock(ctx context.Context, tx *sql.Tx) error
}

type SQLiteDialect struct{}

func (SQLiteDialect) Name() string           { return "sqlite" }
func (SQLiteDialect) IsPG() bool             { return false }
func (SQLiteDialect) Rebind(q string) string { return q }
func (SQLiteDialect) BeginWriteTx(ctx context.Context, db *sql.DB) (*sql.Tx, error) {
	return db.BeginTx(ctx, nil)
}
func (SQLiteDialect) MigrationLock(context.Context, *sql.Tx) error { return nil }
func (SQLiteDialect) AuditLock(context.Context, *sql.Tx) error     { return nil }

type PGDialect struct{ Schema string }

func (PGDialect) Name() string { return "postgresql" }
func (PGDialect) IsPG() bool   { return true }
func (PGDialect) Rebind(query string) string {
	var b strings.Builder
	b.Grow(len(query) + 8)
	n := 0
	for i := 0; i < len(query); i++ {
		if query[i] == '?' {
			n++
			b.WriteByte('$')
			b.WriteString(strconv.Itoa(n))
		} else {
			b.WriteByte(query[i])
		}
	}
	return b.String()
}
func (PGDialect) BeginWriteTx(ctx context.Context, db *sql.DB) (*sql.Tx, error) {
	return db.BeginTx(ctx, nil)
}
func (d PGDialect) advKey(base int64) int64 {
	h := base
	for i := 0; i < len(d.Schema); i++ {
		h = h*31 + int64(d.Schema[i])
	}
	return h
}
func (d PGDialect) MigrationLock(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, d.advKey(84021901))
	return err
}
func (d PGDialect) AuditLock(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, d.advKey(84021902))
	return err
}

type Store struct {
	db            *sql.DB
	readDB        *sql.DB
	dialect       Dialect
	keyRing       *crypto.KeyRing
	hmacKey       []byte
	bus           store.EventBus
	closeDB       bool
	mutSeq        atomic.Uint64
	dataSeq       atomic.Uint64
	rebindMu      sync.RWMutex
	rebindCache   map[string]string
	auditMu       sync.Mutex
	verifiedSeq   int64
	verifiedHash  string
	verifiedClean bool
}

func New(db *sql.DB, dialect Dialect, keyRing *crypto.KeyRing, hmacKey []byte, bus store.EventBus, closeDB bool) *Store {
	if bus == nil {
		bus = NewEventHub()
	}
	return &Store{db: db, readDB: db, dialect: dialect, keyRing: keyRing, hmacKey: append([]byte(nil), hmacKey...), bus: bus, closeDB: closeDB}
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
	s.mutSeq.Add(1)
	if isDataPlaneEvent(evType) {
		s.dataSeq.Add(1)
	}
	if s.bus != nil {
		_ = s.bus.Publish(ctx, store.DomainEvent{Type: evType, APIID: apiID, ConsumerID: consID, Environment: env, EmittedAt: time.Now().UTC()})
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
	return t.UTC().Format(StorageTimeFmt)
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

func ParseTime(src any) (time.Time, bool, bool) {
	switch v := src.(type) {
	case nil:
		return time.Time{}, false, false
	case time.Time:
		return v.UTC(), true, false
	case string:
		if v == "" {
			return time.Time{}, false, false
		}
		for _, l := range []string{time.RFC3339Nano, "2006-01-02 15:04:05"} {
			if ts, err := time.Parse(l, v); err == nil {
				return ts.UTC(), true, false
			}
		}
		return time.Time{}, false, true
	case []byte:
		return ParseTime(string(v))
	default:
		return time.Time{}, false, true
	}
}

type flexTime struct {
	T              time.Time
	Valid, Invalid bool
}

func (ft *flexTime) Scan(src any) error { ft.T, ft.Valid, ft.Invalid = ParseTime(src); return nil }
func (ft flexTime) Ptr() *time.Time {
	if !ft.Valid {
		return nil
	}
	t := ft.T
	return &t
}

func (s *Store) UpsertDatasource(ctx context.Context, rec store.DatasourceRecord, conn store.DatasourceConnection) error {
	raw, err := json.Marshal(conn)
	if err != nil {
		return fmt.Errorf("marshal datasource connection: %w", err)
	}
	sealed, err := s.keyRing.Encrypt(raw)
	if err != nil {
		return fmt.Errorf("encrypt datasource connection: %w", err)
	}
	now := s.timeArg(time.Now().UTC())
	env, status := defStr(rec.Environment, "prod"), defStr(rec.Status, "unknown")
	return s.execBump(ctx, "datasource.upserted", "", "", env, `
		INSERT INTO datasources (id, name, dialect, environment, encrypted_connection, status, owner_team, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, dialect=excluded.dialect, environment=excluded.environment,
			status=excluded.status, encrypted_connection=excluded.encrypted_connection, owner_team=excluded.owner_team, updated_at=excluded.updated_at
	`, rec.ID, rec.Name, rec.Dialect, env, sealed, status, nullStr(rec.OwnerTeam), now, now)
}

func (s *Store) GetDatasource(ctx context.Context, id string) (*store.DatasourceRecord, *store.DatasourceConnection, error) {
	var rec store.DatasourceRecord
	var enc string
	var ot sql.NullString
	var cAt, uAt flexTime
	err := s.ro().QueryRowContext(ctx, s.q(`SELECT id, name, dialect, environment, encrypted_connection, status, owner_team, created_at, updated_at FROM datasources WHERE id = ?`), id).
		Scan(&rec.ID, &rec.Name, &rec.Dialect, &rec.Environment, &enc, &rec.Status, &ot, &cAt, &uAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	rec.OwnerTeam, rec.CreatedAt, rec.UpdatedAt = ot.String, cAt.T, uAt.T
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
	return queryAll(ctx, s.ro(), `SELECT id, name, dialect, environment, status, owner_team, created_at, updated_at FROM datasources ORDER BY id ASC`,
		func(r rowScanner) (store.DatasourceRecord, error) {
			var rec store.DatasourceRecord
			var ot sql.NullString
			var cAt, uAt flexTime
			err := r.Scan(&rec.ID, &rec.Name, &rec.Dialect, &rec.Environment, &rec.Status, &ot, &cAt, &uAt)
			rec.OwnerTeam, rec.CreatedAt, rec.UpdatedAt = ot.String, cAt.T, uAt.T
			return rec, err
		})
}

func (s *Store) ReEncryptAllDatasources(ctx context.Context) (int, error) {
	tx, err := s.dialect.BeginWriteTx(ctx, s.db)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()
	q := `SELECT id, encrypted_connection FROM datasources`
	if s.dialect.IsPG() {
		q += ` FOR UPDATE`
	}
	rows, err := tx.QueryContext(ctx, q)
	if err != nil {
		return 0, err
	}
	type item struct{ id, enc string }
	var items []item
	for rows.Next() {
		var it item
		if err := rows.Scan(&it.id, &it.enc); err != nil {
			_ = rows.Close()
			return 0, err
		}
		items = append(items, it)
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	now, upd, count := s.timeArg(time.Now().UTC()), s.q(`UPDATE datasources SET encrypted_connection = ?, updated_at = ? WHERE id = ?`), 0
	for _, it := range items {
		newEnc, changed, err := s.keyRing.ReEncrypt(it.enc)
		if err != nil {
			return 0, err
		}
		if changed {
			if _, err := tx.ExecContext(ctx, upd, newEnc, now, it.id); err != nil {
				return 0, err
			}
			count++
		}
	}
	whQ := `SELECT id, encrypted_secret FROM webhooks WHERE encrypted_secret != ''`
	if s.dialect.IsPG() {
		whQ += ` FOR UPDATE`
	}
	whRows, err := tx.QueryContext(ctx, whQ)
	if err != nil {
		return 0, err
	}
	var whItems []item
	for whRows.Next() {
		var it item
		if err := whRows.Scan(&it.id, &it.enc); err != nil {
			_ = whRows.Close()
			return 0, err
		}
		whItems = append(whItems, it)
	}
	_ = whRows.Close()
	if err := whRows.Err(); err != nil {
		return 0, err
	}
	whUpd := s.q(`UPDATE webhooks SET encrypted_secret = ?, updated_at = ? WHERE id = ?`)
	for _, it := range whItems {
		newEnc, changed, err := s.keyRing.ReEncrypt(it.enc)
		if err != nil {
			return 0, err
		}
		if changed {
			if _, err := tx.ExecContext(ctx, whUpd, newEnc, now, it.id); err != nil {
				return 0, err
			}
			count++
		}
	}
	return count, tx.Commit()
}

func (s *Store) UpsertAPI(ctx context.Context, api store.APIRecord) error {
	now := s.timeArg(time.Now().UTC())
	return s.execBump(ctx, "api.upserted", api.ID, "", "", `
		INSERT INTO apis (id, name, owner_team, owner_id, active_release_no, acceptance_cases_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, owner_team=excluded.owner_team, owner_id=excluded.owner_id,
			active_release_no=excluded.active_release_no, acceptance_cases_json=excluded.acceptance_cases_json, updated_at=excluded.updated_at
	`, api.ID, api.Name, nullStr(api.OwnerTeam), nullStr(api.OwnerID), api.ActiveReleaseNo, defStr(api.AcceptanceCases, "[]"), now, now)
}

func scanAPI(r rowScanner) (store.APIRecord, error) {
	var a store.APIRecord
	var team, oid sql.NullString
	var cAt, uAt flexTime
	err := r.Scan(&a.ID, &a.Name, &team, &oid, &a.ActiveReleaseNo, &a.AcceptanceCases, &cAt, &uAt)
	a.OwnerTeam, a.OwnerID, a.CreatedAt, a.UpdatedAt = team.String, oid.String, cAt.T, uAt.T
	return a, err
}

func (s *Store) GetAPI(ctx context.Context, id string) (*store.APIRecord, error) {
	return queryOne(ctx, s.ro(), s.q(`SELECT id, name, owner_team, owner_id, active_release_no, `+s.textCast("acceptance_cases_json")+`, created_at, updated_at FROM apis WHERE id = ?`), scanAPI, id)
}
func (s *Store) ListAPIs(ctx context.Context) ([]store.APIRecord, error) {
	return queryAll(ctx, s.ro(), `SELECT id, name, owner_team, owner_id, active_release_no, `+s.textCast("acceptance_cases_json")+`, created_at, updated_at FROM apis ORDER BY id ASC`, scanAPI)
}

func (s *Store) CreateRelease(ctx context.Context, rel store.ReleaseRecord) error {
	env := defStr(rel.Environment, "prod")
	defJSON := "{}"
	if len(rel.DefinitionJSON) > 0 {
		defJSON = string(rel.DefinitionJSON)
	}
	return s.execBump(ctx, "release.activated", rel.APIID, "", env,
		`INSERT INTO releases (api_id, release_no, environment, candidate_id, definition_json, definition_hash, created_by, created_at) VALUES (?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?)`,
		rel.APIID, rel.ReleaseNo, env, nullStr(rel.CandidateID), defJSON, rel.DefinitionHash, rel.CreatedBy, s.timeArg(time.Now().UTC()))
}

func (s *Store) releaseCols() string {
	return `api_id, release_no, environment, candidate_id, ` + s.textCast("definition_json") + `, definition_hash, created_by, created_at`
}
func scanRelease(r rowScanner) (store.ReleaseRecord, error) {
	var rel store.ReleaseRecord
	var candID sql.NullString
	var defStr string
	var cAt flexTime
	err := r.Scan(&rel.APIID, &rel.ReleaseNo, &rel.Environment, &candID, &defStr, &rel.DefinitionHash, &rel.CreatedBy, &cAt)
	rel.CandidateID, rel.DefinitionJSON, rel.CreatedAt = candID.String, json.RawMessage(defStr), cAt.T
	return rel, err
}
func (s *Store) GetActiveRelease(ctx context.Context, apiID, env string) (*store.ReleaseRecord, error) {
	return queryOne(ctx, s.ro(), s.q(`SELECT `+s.releaseCols()+` FROM releases WHERE api_id = ? AND environment = ? ORDER BY release_no DESC LIMIT 1`), scanRelease, apiID, defStr(env, "prod"))
}
func (s *Store) ListActiveReleases(ctx context.Context) ([]store.ReleaseRecord, error) {
	return queryAll(ctx, s.ro(), `SELECT `+s.releaseCols()+` FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY api_id, environment ORDER BY release_no DESC) AS rn FROM releases) r WHERE rn = 1 ORDER BY api_id ASC, environment ASC`, scanRelease)
}
func (s *Store) ListReleases(ctx context.Context, apiID, env string) ([]store.ReleaseRecord, error) {
	q, args := `SELECT `+s.releaseCols()+` FROM releases WHERE api_id = ?`, []any{apiID}
	if strings.TrimSpace(env) != "" {
		q, args = q+` AND environment = ?`, append(args, env)
	}
	return queryAll(ctx, s.ro(), s.q(q+` ORDER BY release_no DESC, environment ASC`), scanRelease, args...)
}
func (s *Store) GetReleaseVersion(ctx context.Context, apiID, env string, releaseNo int) (*store.ReleaseRecord, error) {
	return queryOne(ctx, s.ro(), s.q(`SELECT `+s.releaseCols()+` FROM releases WHERE api_id = ? AND environment = ? AND release_no = ?`), scanRelease, apiID, defStr(env, "prod"), releaseNo)
}

func (s *Store) CreateCandidate(ctx context.Context, c store.CandidateRecord) error {
	now := s.timeArg(time.Now().UTC())
	defJSON, riskJSON := "{}", "{}"
	if len(c.DefinitionJSON) > 0 {
		defJSON = string(c.DefinitionJSON)
	}
	if len(c.RiskJSON) > 0 {
		riskJSON = string(c.RiskJSON)
	}
	_, err := s.db.ExecContext(ctx, s.q(`
		INSERT INTO candidates (id, api_id, environment, base_release_no, state, proposed_by, proposed_via, definition_json, definition_hash, policy_hash, risk_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, `+s.jsonCast("?")+`, ?, ?)
	`), c.ID, c.APIID, c.Environment, c.BaseReleaseNo, c.State, c.ProposedBy, defStr(c.ProposedVia, "http"), defJSON, c.DefinitionHash, c.PolicyHash, riskJSON, now, now)
	return err
}
func scanCandidate(r rowScanner) (store.CandidateRecord, error) {
	var c store.CandidateRecord
	var defStr, riskStr string
	var cAt, uAt flexTime
	err := r.Scan(&c.ID, &c.APIID, &c.Environment, &c.BaseReleaseNo, &c.State, &c.ProposedBy, &c.ProposedVia, &defStr, &c.DefinitionHash, &c.PolicyHash, &riskStr, &cAt, &uAt)
	c.DefinitionJSON, c.RiskJSON, c.CreatedAt, c.UpdatedAt = json.RawMessage(defStr), json.RawMessage(riskStr), cAt.T, uAt.T
	return c, err
}
func (s *Store) candCols() string {
	return `id, api_id, environment, base_release_no, state, proposed_by, proposed_via, ` + s.textCast("definition_json") + `, definition_hash, policy_hash, ` + s.textCast("risk_json") + `, created_at, updated_at`
}
func (s *Store) GetCandidate(ctx context.Context, id string) (*store.CandidateRecord, error) {
	return queryOne(ctx, s.db, s.q(`SELECT `+s.candCols()+` FROM candidates WHERE id = ?`), scanCandidate, id)
}
func (s *Store) ListCandidates(ctx context.Context, apiID string) ([]store.CandidateRecord, error) {
	q, args := `SELECT `+s.candCols()+` FROM candidates`, []any(nil)
	if strings.TrimSpace(apiID) != "" {
		q, args = q+` WHERE api_id = ?`, append(args, apiID)
	}
	return queryAll(ctx, s.db, s.q(q+` ORDER BY created_at DESC`), scanCandidate, args...)
}
func (s *Store) UpdateCandidateState(ctx context.Context, id, state string, riskJSON json.RawMessage) error {
	now := s.timeArg(time.Now().UTC())
	if len(riskJSON) > 0 {
		_, err := s.db.ExecContext(ctx, s.q(`UPDATE candidates SET state = ?, risk_json = `+s.jsonCast("?")+`, updated_at = ? WHERE id = ?`), state, string(riskJSON), now, id)
		return err
	}
	_, err := s.db.ExecContext(ctx, s.q(`UPDATE candidates SET state = ?, updated_at = ? WHERE id = ?`), state, now, id)
	return err
}

func (s *Store) CreateApproval(ctx context.Context, a store.ApprovalRecord) error {
	_, err := s.db.ExecContext(ctx, s.q(`INSERT INTO approvals (id, candidate_id, api_id, environment, definition_hash, policy_hash, base_release_no, reviewer_id, decision, comment, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
		a.ID, a.CandidateID, a.APIID, a.Environment, a.DefinitionHash, a.PolicyHash, a.BaseReleaseNo, a.ReviewerID, a.Decision, a.Comment, s.timeArg(time.Now().UTC()))
	return err
}
func (s *Store) ListApprovals(ctx context.Context, candidateID string) ([]store.ApprovalRecord, error) {
	return queryAll(ctx, s.db, s.q(`SELECT id, candidate_id, api_id, environment, definition_hash, policy_hash, base_release_no, reviewer_id, decision, comment, created_at FROM approvals WHERE candidate_id = ? ORDER BY created_at DESC`),
		func(r rowScanner) (store.ApprovalRecord, error) {
			var a store.ApprovalRecord
			var cAt flexTime
			err := r.Scan(&a.ID, &a.CandidateID, &a.APIID, &a.Environment, &a.DefinitionHash, &a.PolicyHash, &a.BaseReleaseNo, &a.ReviewerID, &a.Decision, &a.Comment, &cAt)
			a.CreatedAt = cAt.T
			return a, err
		}, candidateID)
}

func (s *Store) AcquireEditLock(ctx context.Context, apiID, holderID, holderName string, ttl time.Duration) (*store.EditLockRecord, error) {
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	now := time.Now().UTC()
	exp := now.Add(ttl)
	res, err := s.db.ExecContext(ctx, s.q(`
		INSERT INTO edit_locks (api_id, holder_id, holder_name, expires_at, updated_at) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(api_id) DO UPDATE SET holder_id=excluded.holder_id, holder_name=excluded.holder_name, expires_at=excluded.expires_at, updated_at=excluded.updated_at
		WHERE edit_locks.holder_id = excluded.holder_id OR edit_locks.expires_at <= excluded.updated_at
	`), apiID, holderID, holderName, s.timeArg(exp), s.timeArg(now))
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 1 {
		return &store.EditLockRecord{APIID: apiID, HolderID: holderID, HolderName: holderName, ExpiresAt: exp, UpdatedAt: now}, nil
	}
	cur, gErr := s.GetEditLock(ctx, apiID)
	if gErr != nil {
		return nil, gErr
	}
	return cur, store.ErrEditLockHeld
}
func (s *Store) GetEditLock(ctx context.Context, apiID string) (*store.EditLockRecord, error) {
	var expValid bool
	cur, err := queryOne(ctx, s.db, s.q(`SELECT api_id, holder_id, holder_name, expires_at, updated_at FROM edit_locks WHERE api_id = ?`),
		func(r rowScanner) (store.EditLockRecord, error) {
			var l store.EditLockRecord
			var eAt, uAt flexTime
			err := r.Scan(&l.APIID, &l.HolderID, &l.HolderName, &eAt, &uAt)
			expValid, l.ExpiresAt, l.UpdatedAt = eAt.Valid, eAt.T, uAt.T
			return l, err
		}, apiID)
	if err != nil || cur == nil || !expValid || !cur.ExpiresAt.After(time.Now().UTC()) {
		return nil, err
	}
	return cur, nil
}
func (s *Store) ReleaseEditLock(ctx context.Context, apiID, holderID string, force bool) error {
	if force {
		_, err := s.db.ExecContext(ctx, s.q(`DELETE FROM edit_locks WHERE api_id = ?`), apiID)
		return err
	}
	res, err := s.db.ExecContext(ctx, s.q(`DELETE FROM edit_locks WHERE api_id = ? AND (holder_id = ? OR expires_at <= ?)`), apiID, holderID, s.timeArg(time.Now().UTC()))
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err == nil && n > 0 {
		return nil
	}
	cur, err := s.GetEditLock(ctx, apiID)
	if err != nil {
		return err
	}
	if cur != nil && cur.HolderID != holderID {
		return store.ErrEditLockHeld
	}
	return nil
}

func (s *Store) UpsertConsumer(ctx context.Context, c store.ConsumerRecord) error {
	cidrsJSON, err := marshalSlice(c.AllowedCIDRs)
	if err != nil {
		return err
	}
	now := s.timeArg(time.Now().UTC())
	return s.execBump(ctx, "consumer.upserted", "", c.ID, "", `
		INSERT INTO consumers (id, name, kind, team, allowed_cidrs_json, status, revoked_at, created_at, updated_at) VALUES (?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, team=excluded.team, allowed_cidrs_json=excluded.allowed_cidrs_json, status=excluded.status, revoked_at=excluded.revoked_at, updated_at=excluded.updated_at
	`, c.ID, c.Name, defStr(c.Kind, "agent"), nullStr(c.Team), cidrsJSON, defStr(c.Status, "active"), s.nullTimeArg(c.RevokedAt), now, now)
}
func scanConsumer(r rowScanner) (store.ConsumerRecord, error) {
	var c store.ConsumerRecord
	var team sql.NullString
	var cidrsStr string
	var rev, cAt, uAt flexTime
	err := r.Scan(&c.ID, &c.Name, &c.Kind, &team, &cidrsStr, &c.Status, &rev, &cAt, &uAt)
	if cidrsStr != "" {
		_ = json.Unmarshal([]byte(cidrsStr), &c.AllowedCIDRs)
	}
	c.Team, c.RevokedAt, c.CreatedAt, c.UpdatedAt = team.String, rev.Ptr(), cAt.T, uAt.T
	return c, err
}
func (s *Store) consumerCols() string {
	return `id, name, kind, team, ` + s.textCast("allowed_cidrs_json") + `, status, revoked_at, created_at, updated_at`
}
func (s *Store) GetConsumer(ctx context.Context, id string) (*store.ConsumerRecord, error) {
	return queryOne(ctx, s.ro(), s.q(`SELECT `+s.consumerCols()+` FROM consumers WHERE id = ?`), scanConsumer, id)
}
func (s *Store) ListConsumers(ctx context.Context) ([]store.ConsumerRecord, error) {
	return queryAll(ctx, s.ro(), `SELECT `+s.consumerCols()+` FROM consumers ORDER BY id ASC`, scanConsumer)
}
func (s *Store) CreateConsumerCredential(ctx context.Context, c store.ConsumerCredentialRecord) error {
	return s.execBump(ctx, "consumer_credential.created", "", c.ConsumerID, "",
		`INSERT INTO consumer_credentials (id, consumer_id, name, prefix, secret_hash, revoked_at, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		c.ID, c.ConsumerID, c.Name, c.Prefix, c.SecretHash, s.nullTimeArg(c.RevokedAt), s.nullTimeArg(c.ExpiresAt), s.timeArg(time.Now().UTC()))
}
func (s *Store) ListConsumerCredentials(ctx context.Context, consumerID string) ([]store.ConsumerCredentialRecord, error) {
	return queryAll(ctx, s.ro(), s.q(`SELECT id, consumer_id, name, prefix, revoked_at, expires_at, created_at FROM consumer_credentials WHERE consumer_id = ? ORDER BY created_at DESC`),
		func(r rowScanner) (store.ConsumerCredentialRecord, error) {
			var cr store.ConsumerCredentialRecord
			var rev, exp, cAt flexTime
			err := r.Scan(&cr.ID, &cr.ConsumerID, &cr.Name, &cr.Prefix, &rev, &exp, &cAt)
			cr.RevokedAt, cr.ExpiresAt, cr.CreatedAt = rev.Ptr(), exp.Ptr(), cAt.T
			return cr, err
		}, consumerID)
}
func (s *Store) ListAllConsumerCredentials(ctx context.Context) ([]store.ConsumerCredentialRecord, error) {
	return queryAll(ctx, s.ro(), `SELECT id, consumer_id, name, prefix, revoked_at, expires_at, created_at FROM consumer_credentials ORDER BY created_at DESC`,
		func(r rowScanner) (store.ConsumerCredentialRecord, error) {
			var cr store.ConsumerCredentialRecord
			var rev, exp, cAt flexTime
			err := r.Scan(&cr.ID, &cr.ConsumerID, &cr.Name, &cr.Prefix, &rev, &exp, &cAt)
			cr.RevokedAt, cr.ExpiresAt, cr.CreatedAt = rev.Ptr(), exp.Ptr(), cAt.T
			return cr, err
		})
}
func (s *Store) AuthenticateConsumerBySecretHash(ctx context.Context, secretHash string) (*store.ConsumerRecord, error) {
	c, _, err := s.AuthenticateConsumerCredential(ctx, secretHash)
	return c, err
}

func (s *Store) AuthenticateConsumerCredential(ctx context.Context, secretHash string) (*store.ConsumerRecord, *time.Time, error) {
	var c store.ConsumerRecord
	var team sql.NullString
	var cidrsStr string
	var cRev, credRev, credExp, cAt, uAt flexTime
	err := s.ro().QueryRowContext(ctx, s.q(`
		SELECT c.id, c.name, c.kind, c.team, `+s.textCast("c.allowed_cidrs_json")+`, c.status, c.revoked_at, c.created_at, c.updated_at, cc.revoked_at, cc.expires_at
		FROM consumer_credentials cc INNER JOIN consumers c ON c.id = cc.consumer_id WHERE cc.secret_hash = ?
	`), secretHash).Scan(&c.ID, &c.Name, &c.Kind, &team, &cidrsStr, &c.Status, &cRev, &cAt, &uAt, &credRev, &credExp)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, nil
	}
	if err != nil || cRev.Valid || cRev.Invalid || credRev.Valid || credRev.Invalid || c.Status != "active" || credExp.Invalid || (credExp.Valid && !credExp.T.After(time.Now().UTC())) {
		return nil, nil, err
	}
	if cidrsStr != "" {
		_ = json.Unmarshal([]byte(cidrsStr), &c.AllowedCIDRs)
	}
	c.Team, c.CreatedAt, c.UpdatedAt = team.String, cAt.T, uAt.T
	return &c, credExp.Ptr(), nil
}

func (s *Store) UpsertAccount(ctx context.Context, acc store.AccountRecord) error {
	rolesJSON, err := marshalSlice(acc.Roles)
	if err != nil {
		return err
	}
	now := s.timeArg(time.Now().UTC())
	return s.execBump(ctx, "account.upserted", "", "", "", `
		INSERT INTO accounts (id, name, kind, roles_json, team, department, region, status, password_hash, created_at, updated_at)
		VALUES (?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, roles_json=excluded.roles_json, team=excluded.team,
			department=excluded.department, region=excluded.region, status=excluded.status,
			password_hash=COALESCE(excluded.password_hash, accounts.password_hash), updated_at=excluded.updated_at
	`, acc.ID, acc.Name, defStr(acc.Kind, "human"), rolesJSON, nullStr(acc.Team), nullStr(acc.Department), nullStr(acc.Region), defStr(acc.Status, "active"), nullStr(acc.PasswordHash), now, now)
}
func scanAccount(withPW bool) func(rowScanner) (store.AccountRecord, error) {
	return func(r rowScanner) (store.AccountRecord, error) {
		var a store.AccountRecord
		var rolesStr string
		var team, dept, reg, pw sql.NullString
		var cAt, uAt flexTime
		var err error
		if withPW {
			err = r.Scan(&a.ID, &a.Name, &a.Kind, &rolesStr, &team, &dept, &reg, &a.Status, &pw, &cAt, &uAt)
		} else {
			err = r.Scan(&a.ID, &a.Name, &a.Kind, &rolesStr, &team, &dept, &reg, &a.Status, &cAt, &uAt)
		}
		_ = json.Unmarshal([]byte(rolesStr), &a.Roles)
		a.Team, a.Department, a.Region, a.PasswordHash, a.CreatedAt, a.UpdatedAt = team.String, dept.String, reg.String, pw.String, cAt.T, uAt.T
		return a, err
	}
}
func (s *Store) GetAccount(ctx context.Context, id string) (*store.AccountRecord, error) {
	return queryOne(ctx, s.db, s.q(`SELECT id, name, kind, `+s.textCast("roles_json")+`, team, department, region, status, password_hash, created_at, updated_at FROM accounts WHERE id = ?`), scanAccount(true), id)
}
func (s *Store) ListAccounts(ctx context.Context) ([]store.AccountRecord, error) {
	return queryAll(ctx, s.db, `SELECT id, name, kind, `+s.textCast("roles_json")+`, team, department, region, status, created_at, updated_at FROM accounts ORDER BY id ASC`, scanAccount(false))
}
func (s *Store) CreateAuthorToken(ctx context.Context, tok store.AuthorTokenRecord) error {
	_, err := s.db.ExecContext(ctx, s.q(`INSERT INTO author_tokens (id, account_id, name, prefix, token_hash, revoked_at, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
		tok.ID, tok.AccountID, tok.Name, tok.Prefix, tok.TokenHash, s.nullTimeArg(tok.RevokedAt), s.nullTimeArg(tok.ExpiresAt), s.timeArg(time.Now().UTC()))
	return err
}
func (s *Store) AuthenticateAuthorByTokenHash(ctx context.Context, tokenHash string) (*store.AccountRecord, error) {
	var acc store.AccountRecord
	var rolesStr string
	var team, dept, region sql.NullString
	var tokRev, tokExp, cAt, uAt flexTime
	err := s.db.QueryRowContext(ctx, s.q(`
		SELECT a.id, a.name, a.kind, `+s.textCast("a.roles_json")+`, a.team, a.department, a.region, a.status, a.created_at, a.updated_at, t.revoked_at, t.expires_at
		FROM author_tokens t INNER JOIN accounts a ON a.id = t.account_id WHERE t.token_hash = ?
	`), tokenHash).Scan(&acc.ID, &acc.Name, &acc.Kind, &rolesStr, &team, &dept, &region, &acc.Status, &cAt, &uAt, &tokRev, &tokExp)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil || tokRev.Valid || tokRev.Invalid || acc.Status != "active" || tokExp.Invalid || (tokExp.Valid && !tokExp.T.After(time.Now().UTC())) {
		return nil, err
	}
	_ = json.Unmarshal([]byte(rolesStr), &acc.Roles)
	acc.Team, acc.Department, acc.Region, acc.CreatedAt, acc.UpdatedAt = team.String, dept.String, region.String, cAt.T, uAt.T
	return &acc, nil
}

func (s *Store) CreateSession(ctx context.Context, sess store.SessionRecord) error {
	_, err := s.db.ExecContext(ctx, s.q(`INSERT INTO sessions (id, account_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`),
		sess.ID, sess.AccountID, sess.CSRFToken, s.timeArg(sess.ExpiresAt), s.timeArg(time.Now().UTC()))
	return err
}
func (s *Store) GetSession(ctx context.Context, id string) (*store.SessionRecord, error) {
	var expValid bool
	sess, err := queryOne(ctx, s.db, s.q(`SELECT id, account_id, csrf_token, expires_at, created_at FROM sessions WHERE id = ?`),
		func(r rowScanner) (store.SessionRecord, error) {
			var sr store.SessionRecord
			var eAt, cAt flexTime
			err := r.Scan(&sr.ID, &sr.AccountID, &sr.CSRFToken, &eAt, &cAt)
			expValid, sr.ExpiresAt, sr.CreatedAt = eAt.Valid, eAt.T, cAt.T
			return sr, err
		}, id)
	if err != nil || sess == nil || !expValid || !sess.ExpiresAt.After(time.Now().UTC()) {
		return nil, err
	}
	return sess, nil
}
func (s *Store) DeleteSession(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, s.q(`DELETE FROM sessions WHERE id = ?`), id)
	return err
}

func (s *Store) UpsertBinding(ctx context.Context, b store.AccessBindingRecord) error {
	env, rate := defStr(b.Environment, "prod"), b.RateLimitPerMin
	if rate <= 0 {
		rate = 120
	}
	fieldsJSON, err := marshalSlice(b.AllowedFields)
	if err != nil {
		return err
	}
	return s.execBump(ctx, "binding.upserted", b.APIID, b.ConsumerID, env, `
		INSERT INTO access_bindings (id, consumer_id, api_id, environment, allowed_fields_json, rate_limit_per_min, approved_by, revoked_at, expires_at, created_at)
		VALUES (?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?, ?, ?)
		ON CONFLICT(consumer_id, api_id, environment) DO UPDATE SET allowed_fields_json=excluded.allowed_fields_json,
			rate_limit_per_min=excluded.rate_limit_per_min, approved_by=excluded.approved_by, revoked_at=excluded.revoked_at, expires_at=excluded.expires_at
	`, b.ID, b.ConsumerID, b.APIID, env, fieldsJSON, rate, b.ApprovedBy, s.nullTimeArg(b.RevokedAt), s.nullTimeArg(b.ExpiresAt), s.timeArg(time.Now().UTC()))
}
func (s *Store) bindCols() string {
	return `id, consumer_id, api_id, environment, ` + s.textCast("allowed_fields_json") + `, rate_limit_per_min, approved_by, revoked_at, expires_at, created_at`
}
func scanBinding(r rowScanner) (store.AccessBindingRecord, error) {
	var b store.AccessBindingRecord
	var fieldsStr string
	var rev, exp, cAt flexTime
	err := r.Scan(&b.ID, &b.ConsumerID, &b.APIID, &b.Environment, &fieldsStr, &b.RateLimitPerMin, &b.ApprovedBy, &rev, &exp, &cAt)
	_ = json.Unmarshal([]byte(fieldsStr), &b.AllowedFields)
	b.RevokedAt, b.ExpiresAt, b.CreatedAt = rev.Ptr(), exp.Ptr(), cAt.T
	return b, err
}
func (s *Store) GetBinding(ctx context.Context, consumerID, apiID, env string) (*store.AccessBindingRecord, error) {
	return queryOne(ctx, s.ro(), s.q(`SELECT `+s.bindCols()+` FROM access_bindings WHERE consumer_id = ? AND api_id = ? AND environment = ? AND revoked_at IS NULL`), scanBinding, consumerID, apiID, defStr(env, "prod"))
}
func (s *Store) ListBindings(ctx context.Context, filter store.BindingFilter) ([]store.AccessBindingRecord, error) {
	var clauses []string
	var args []any
	for _, kv := range []struct{ col, val string }{{"consumer_id = ?", filter.ConsumerID}, {"api_id = ?", filter.APIID}, {"environment = ?", filter.Environment}} {
		if kv.val != "" {
			clauses, args = append(clauses, kv.col), append(args, kv.val)
		}
	}
	q := `SELECT ` + s.bindCols() + ` FROM access_bindings`
	if len(clauses) > 0 {
		q += " WHERE " + strings.Join(clauses, " AND ")
	}
	return queryAll(ctx, s.ro(), s.q(q+" ORDER BY created_at ASC"), scanBinding, args...)
}

func (s *Store) accessReqCols() string {
	return `id, consumer_id, api_id, environment, ` + s.textCast("requested_fields_json") + `, rate_limit_per_min, reason, state, requested_by, reviewed_by, review_comment, binding_id, created_at, updated_at, reviewed_at`
}
func scanAccessReq(r rowScanner) (store.AccessRequestRecord, error) {
	var ar store.AccessRequestRecord
	var fieldsStr string
	var revBy, revComment, bindID sql.NullString
	var cAt, uAt, rAt flexTime
	err := r.Scan(&ar.ID, &ar.ConsumerID, &ar.APIID, &ar.Environment, &fieldsStr, &ar.RateLimitPerMin, &ar.Reason, &ar.State, &ar.RequestedBy, &revBy, &revComment, &bindID, &cAt, &uAt, &rAt)
	_ = json.Unmarshal([]byte(fieldsStr), &ar.RequestedFields)
	ar.ReviewedBy, ar.ReviewComment, ar.BindingID, ar.CreatedAt, ar.UpdatedAt, ar.ReviewedAt = revBy.String, revComment.String, bindID.String, cAt.T, uAt.T, rAt.Ptr()
	return ar, err
}
func (s *Store) CreateAccessRequest(ctx context.Context, ar store.AccessRequestRecord) error {
	env, rate, state := defStr(ar.Environment, "prod"), ar.RateLimitPerMin, defStr(ar.State, "PENDING")
	if rate <= 0 {
		rate = 120
	}
	fieldsJSON, err := marshalSlice(ar.RequestedFields)
	if err != nil {
		return err
	}
	now := s.timeArg(time.Now().UTC())
	return s.execBump(ctx, "access_request.created", ar.APIID, ar.ConsumerID, env, `
		INSERT INTO access_requests (id, consumer_id, api_id, environment, requested_fields_json, rate_limit_per_min, reason, state, requested_by, created_at, updated_at)
		VALUES (?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?, ?, ?, ?)
	`, ar.ID, ar.ConsumerID, ar.APIID, env, fieldsJSON, rate, ar.Reason, state, ar.RequestedBy, now, now)
}
func (s *Store) GetAccessRequest(ctx context.Context, id string) (*store.AccessRequestRecord, error) {
	return queryOne(ctx, s.db, s.q(`SELECT `+s.accessReqCols()+` FROM access_requests WHERE id = ?`), scanAccessReq, id)
}
func (s *Store) ListAccessRequests(ctx context.Context, state string) ([]store.AccessRequestRecord, error) {
	q, args := `SELECT `+s.accessReqCols()+` FROM access_requests`, []any(nil)
	if st := strings.TrimSpace(state); st != "" {
		q, args = q+` WHERE state = ?`, append(args, st)
	}
	return queryAll(ctx, s.db, s.q(q+` ORDER BY created_at DESC`), scanAccessReq, args...)
}
func (s *Store) ReviewAccessRequest(ctx context.Context, id, state, reviewerID, comment, bindingID string) error {
	now := s.timeArg(time.Now().UTC())
	return s.execBump(ctx, "access_request.reviewed", "", "", "",
		`UPDATE access_requests SET state = ?, reviewed_by = ?, review_comment = ?, binding_id = ?, reviewed_at = ?, updated_at = ? WHERE id = ?`,
		state, reviewerID, comment, nullStr(bindingID), now, now, id)
}

func (s *Store) CreateWriteTicket(ctx context.Context, t store.WriteTicketRecord) error {
	_, err := s.db.ExecContext(ctx, s.q(`INSERT INTO write_tickets (id, api_id, environment, max_estimated_rows, requested_by, approved_by, reason, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`),
		t.ID, t.APIID, defStr(t.Environment, "prod"), t.MaxEstimatedRows, t.RequestedBy, t.ApprovedBy, t.Reason, s.nullTimeArg(t.ExpiresAt), s.timeArg(time.Now().UTC()))
	return err
}
func scanWriteTicket(r rowScanner) (store.WriteTicketRecord, error) {
	var t store.WriteTicketRecord
	var exp, cons, cAt flexTime
	err := r.Scan(&t.ID, &t.APIID, &t.Environment, &t.MaxEstimatedRows, &t.RequestedBy, &t.ApprovedBy, &t.Reason, &exp, &cons, &cAt)
	t.ExpiresAt, t.ConsumedAt, t.CreatedAt = exp.Ptr(), cons.Ptr(), cAt.T
	return t, err
}

func (s *Store) GetWriteTicket(ctx context.Context, id string) (*store.WriteTicketRecord, error) {
	return queryOne(ctx, s.db, s.q(`SELECT id, api_id, environment, max_estimated_rows, requested_by, approved_by, reason, expires_at, consumed_at, created_at FROM write_tickets WHERE id = ?`), scanWriteTicket, id)
}

func (s *Store) ListWriteTickets(ctx context.Context, filter store.WriteTicketFilter) ([]store.WriteTicketRecord, error) {
	q := `SELECT id, api_id, environment, max_estimated_rows, requested_by, approved_by, reason, expires_at, consumed_at, created_at FROM write_tickets`
	var conds []string
	var args []any
	if v := strings.TrimSpace(filter.APIID); v != "" {
		conds = append(conds, "api_id = ?")
		args = append(args, v)
	}
	if v := strings.TrimSpace(filter.Environment); v != "" {
		conds = append(conds, "environment = ?")
		args = append(args, v)
	}
	now := s.timeArg(time.Now().UTC())
	switch strings.ToLower(strings.TrimSpace(filter.State)) {
	case "pending":
		conds = append(conds, "approved_by = ''")
	case "approved":
		conds = append(conds, "approved_by <> '' AND consumed_at IS NULL AND (expires_at IS NULL OR expires_at > ?)")
		args = append(args, now)
	case "consumed":
		conds = append(conds, "consumed_at IS NOT NULL")
	case "expired":
		conds = append(conds, "consumed_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?")
		args = append(args, now)
	}
	if len(conds) > 0 {
		q += " WHERE " + strings.Join(conds, " AND ")
	}
	return queryAll(ctx, s.db, s.q(q+` ORDER BY created_at DESC`), scanWriteTicket, args...)
}
func (s *Store) ApproveWriteTicket(ctx context.Context, id, approverID string, expiresAt time.Time) error {
	now := s.timeArg(time.Now().UTC())
	res, err := s.db.ExecContext(ctx, s.q(`UPDATE write_tickets SET approved_by = ?, expires_at = ? WHERE id = ? AND approved_by = '' AND consumed_at IS NULL AND requested_by <> ? AND (expires_at IS NULL OR expires_at > ?)`),
		approverID, s.timeArg(expiresAt), id, approverID, now)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 1 {
		return nil
	}
	t, err := s.GetWriteTicket(ctx, id)
	if err != nil {
		return err
	}
	if t == nil {
		return berr.New(berr.CodeNotFound, "Write approval ticket not found")
	}
	switch {
	case t.RequestedBy == approverID:
		return berr.New(berr.CodeForbidden, "Separation of duties: the requester cannot approve their own write ticket")
	case t.ApprovedBy != "":
		return berr.New(berr.CodeForbidden, "Write approval ticket has already been approved")
	case t.ConsumedAt != nil:
		return berr.New(berr.CodeForbidden, "Write approval ticket has already been consumed")
	case t.ExpiresAt != nil && !t.ExpiresAt.After(time.Now().UTC()):
		return berr.New(berr.CodeForbidden, "Write approval ticket has expired")
	default:
		return berr.New(berr.CodeForbidden, "Write approval ticket cannot be approved")
	}
}
func (s *Store) RevokeWriteTicket(ctx context.Context, id string) error {
	now := s.timeArg(time.Now().UTC())
	res, err := s.db.ExecContext(ctx, s.q(`UPDATE write_tickets SET expires_at = ? WHERE id = ? AND consumed_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`), now, id, now)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 1 {
		return nil
	}
	t, err := s.GetWriteTicket(ctx, id)
	if err != nil {
		return err
	}
	if t == nil {
		return berr.New(berr.CodeNotFound, "Write approval ticket not found")
	}
	return berr.New(berr.CodeForbidden, "Write approval ticket is already consumed or expired")
}
func (s *Store) ConsumeWriteTicket(ctx context.Context, id string) error {
	now := s.timeArg(time.Now().UTC())
	res, err := s.db.ExecContext(ctx, s.q(`UPDATE write_tickets SET consumed_at = ? WHERE id = ? AND approved_by <> '' AND consumed_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`), now, id, now)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return berr.New(berr.CodeForbidden, "Write approval ticket is unapproved, invalid, expired, or already consumed")
	}
	return nil
}

func (s *Store) RecordInvocation(ctx context.Context, inv store.InvocationRecord) error {
	return s.RecordInvocationsBatch(ctx, []store.InvocationRecord{inv})
}
func (s *Store) RecordInvocationsBatch(ctx context.Context, batch []store.InvocationRecord) error {
	if len(batch) == 0 {
		return nil
	}
	now := s.timeArg(time.Now().UTC())
	const cols = `INSERT INTO invocations (id, consumer_id, binding_id, api_id, release_no, environment, channel, outcome, error_code, duration_ms, row_count, returned_fields_json, param_hash, trace_id, created_at) VALUES `
	rowTuple := `(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ` + s.jsonCast("?") + `, ?, ?, ?)`

	execChunk := func(dbOrTx interface {
		ExecContext(context.Context, string, ...any) (sql.Result, error)
	}, chunk []store.InvocationRecord) error {
		var sb strings.Builder
		sb.Grow(len(cols) + len(chunk)*(len(rowTuple)+2))
		sb.WriteString(cols)
		args := make([]any, 0, len(chunk)*15)
		for i, inv := range chunk {
			if i > 0 {
				sb.WriteByte(',')
			}
			sb.WriteString(rowTuple)
			fj, err := marshalSlice(inv.ReturnedFields)
			if err != nil {
				return err
			}
			args = append(args, inv.ID, nullStr(inv.ConsumerID), nullStr(inv.BindingID), inv.APIID, inv.ReleaseNo, defStr(inv.Environment, "prod"), inv.Channel, inv.Outcome, nullStr(inv.ErrorCode), inv.DurationMs, inv.RowCount, fj, inv.ParamHash, inv.TraceID, now)
		}
		_, err := dbOrTx.ExecContext(ctx, s.q(sb.String()), args...)
		return err
	}

	const maxChunk = 48
	if len(batch) <= maxChunk {
		return execChunk(s.db, batch)
	}
	tx, err := s.dialect.BeginWriteTx(ctx, s.db)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for off := 0; off < len(batch); off += maxChunk {
		end := min(off+maxChunk, len(batch))
		if err := execChunk(tx, batch[off:end]); err != nil {
			return err
		}
	}
	return tx.Commit()
}
func (s *Store) ListInvocations(ctx context.Context, apiID string, limit int) ([]store.InvocationRecord, error) {
	q, args := `SELECT id, consumer_id, binding_id, api_id, release_no, environment, channel, outcome, error_code, duration_ms, row_count, `+s.textCast("returned_fields_json")+`, param_hash, trace_id, created_at FROM invocations`, []any(nil)
	if apiID != "" {
		q, args = q+` WHERE api_id = ?`, append(args, apiID)
	}
	q += ` ORDER BY created_at DESC`
	if limit > 0 {
		q, args = q+` LIMIT ?`, append(args, limit)
	}
	return queryAll(ctx, s.ro(), s.q(q), func(r rowScanner) (store.InvocationRecord, error) {
		var inv store.InvocationRecord
		var consID, bindID, errCode sql.NullString
		var fieldsStr string
		var cAt flexTime
		err := r.Scan(&inv.ID, &consID, &bindID, &inv.APIID, &inv.ReleaseNo, &inv.Environment, &inv.Channel, &inv.Outcome, &errCode, &inv.DurationMs, &inv.RowCount, &fieldsStr, &inv.ParamHash, &inv.TraceID, &cAt)
		inv.ConsumerID, inv.BindingID, inv.ErrorCode, inv.CreatedAt = consID.String, bindID.String, errCode.String, cAt.T
		_ = json.Unmarshal([]byte(fieldsStr), &inv.ReturnedFields)
		return inv, err
	}, args...)
}

// PurgeInvocations removes invocation history older than the retention
// cutoff. Rows are selected first so the statement works on both SQLite and
// PostgreSQL without dialect-specific DELETE ... LIMIT syntax.
func (s *Store) PurgeInvocations(ctx context.Context, before time.Time, batch int) (int, error) {
	if batch <= 0 {
		batch = 1000
	}
	batch = min(batch, 500)
	rows, err := s.db.QueryContext(ctx, s.q(`SELECT id FROM invocations WHERE created_at < ? ORDER BY created_at LIMIT ?`), s.timeArg(before), batch)
	if err != nil {
		return 0, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return 0, err
		}
		ids = append(ids, id)
	}
	closeErr := rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	if closeErr != nil {
		return 0, closeErr
	}
	if len(ids) == 0 {
		return 0, nil
	}
	placeholders := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		placeholders[i] = "?"
		args[i] = id
	}
	res, err := s.db.ExecContext(ctx, s.q(`DELETE FROM invocations WHERE id IN (`+strings.Join(placeholders, ",")+`)`), args...)
	if err != nil {
		return 0, err
	}
	deleted, _ := res.RowsAffected()
	return int(deleted), nil
}

func (s *Store) CreateDeviceCode(ctx context.Context, rec store.DeviceCodeRecord) error {
	sealed := ""
	if rec.Token != "" {
		var err error
		if sealed, err = s.keyRing.Encrypt([]byte(rec.Token)); err != nil {
			return err
		}
	}
	_, err := s.db.ExecContext(ctx, s.q(`INSERT INTO device_codes (device_code, user_code, status, expires_at, account_id, token_enc, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`),
		rec.DeviceCode, strings.ToUpper(strings.TrimSpace(rec.UserCode)), defStr(rec.Status, "pending"),
		s.timeArg(rec.ExpiresAt), rec.AccountID, sealed, s.timeArg(time.Now().UTC()))
	return err
}

func (s *Store) CountPendingDeviceCodes(ctx context.Context, now time.Time) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, s.q(`SELECT COUNT(*) FROM device_codes WHERE status = 'pending' AND expires_at > ?`), s.timeArg(now)).Scan(&n)
	return n, err
}

func (s *Store) PruneDeviceCodes(ctx context.Context, now time.Time) error {
	_, err := s.db.ExecContext(ctx, s.q(`DELETE FROM device_codes WHERE expires_at <= ?`), s.timeArg(now))
	return err
}

func (s *Store) FindPendingDeviceCode(ctx context.Context, userCode string, now time.Time) (*store.DeviceCodeRecord, error) {
	rec, err := s.scanDeviceCodeRow(s.db.QueryRowContext(ctx,
		s.q(`SELECT device_code, user_code, status, expires_at, account_id, token_enc FROM device_codes WHERE user_code = ? AND status = 'pending' AND expires_at > ? LIMIT 1`),
		strings.ToUpper(strings.TrimSpace(userCode)), s.timeArg(now)))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return rec, err
}

func (s *Store) ResolveDeviceCode(ctx context.Context, userCode, status, accountID, token string, now time.Time) (bool, error) {
	if status != "approved" && status != "denied" {
		return false, berr.New(berr.CodeValidationFailed, "Device code status must be approved or denied")
	}
	sealed := ""
	if token != "" {
		var err error
		if sealed, err = s.keyRing.Encrypt([]byte(token)); err != nil {
			return false, err
		}
	}
	res, err := s.db.ExecContext(ctx,
		s.q(`UPDATE device_codes SET status = ?, account_id = ?, token_enc = ? WHERE user_code = ? AND status = 'pending' AND expires_at > ?`),
		status, accountID, sealed, strings.ToUpper(strings.TrimSpace(userCode)), s.timeArg(now))
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n == 1, nil
}

// ConsumeDeviceCode returns a resolved flow and removes it. Pending flows are
// returned without deletion so the client can keep polling.
func (s *Store) ConsumeDeviceCode(ctx context.Context, deviceCode string, now time.Time) (*store.DeviceCodeRecord, error) {
	tx, err := s.dialect.BeginWriteTx(ctx, s.db)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()
	rec, err := s.scanDeviceCodeRow(tx.QueryRowContext(ctx,
		s.q(`SELECT device_code, user_code, status, expires_at, account_id, token_enc FROM device_codes WHERE device_code = ? AND expires_at > ?`),
		deviceCode, s.timeArg(now)))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if rec.Status == "pending" {
		return rec, nil
	}
	res, err := tx.ExecContext(ctx, s.q(`DELETE FROM device_codes WHERE device_code = ? AND status = ?`), deviceCode, rec.Status)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return nil, nil
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return rec, nil
}

func (s *Store) scanDeviceCodeRow(row rowScanner) (*store.DeviceCodeRecord, error) {
	var rec store.DeviceCodeRecord
	var tokenEnc string
	var exp flexTime
	if err := row.Scan(&rec.DeviceCode, &rec.UserCode, &rec.Status, &exp, &rec.AccountID, &tokenEnc); err != nil {
		return nil, err
	}
	rec.ExpiresAt = exp.T
	if tokenEnc != "" {
		plain, _, err := s.keyRing.Decrypt(tokenEnc)
		if err != nil {
			return nil, err
		}
		rec.Token = string(plain)
	}
	return &rec, nil
}

// snapshotSignKey derives a purpose-specific key so bundle signatures cannot
// be replayed as audit chain MACs or parameter hashes.
func (s *Store) snapshotSignKey() []byte {
	mac := hmac.New(sha256.New, s.hmacKey)
	_, _ = mac.Write([]byte("snapshot-sign-v1"))
	return mac.Sum(nil)
}

func (s *Store) SignBundle(_ context.Context, payload []byte) (string, error) {
	if len(payload) == 0 {
		return "", berr.New(berr.CodeValidationFailed, "snapshot payload is required")
	}
	return "hmac-sha256:" + hash.HMACSHA256Hex(s.snapshotSignKey(), payload), nil
}

func (s *Store) VerifyBundle(_ context.Context, payload []byte, signature string) error {
	if len(payload) == 0 || signature == "" {
		return berr.New(berr.CodeValidationFailed, "snapshot payload and signature are required")
	}
	expected, err := s.SignBundle(context.Background(), payload)
	if err != nil {
		return err
	}
	if !hash.ConstantTimeEqual(expected, signature) {
		return berr.New(berr.CodeValidationFailed, "snapshot signature verification failed")
	}
	return nil
}

func (s *Store) AppendAudit(ctx context.Context, ev audit.Event) (audit.Event, error) {
	if ev.EventID == "" {
		var rb [16]byte
		_, _ = rand.Read(rb[:])
		ev.EventID = "evt_" + hex.EncodeToString(rb[:])
	}
	if ev.MetadataJSON == "" {
		ev.MetadataJSON = "{}"
	} else {
		var compact bytes.Buffer
		if json.Compact(&compact, []byte(ev.MetadataJSON)) == nil {
			ev.MetadataJSON = compact.String()
		}
	}
	s.auditMu.Lock()
	defer s.auditMu.Unlock()
	tx, err := s.dialect.BeginWriteTx(ctx, s.db)
	if err != nil {
		return ev, err
	}
	defer func() { _ = tx.Rollback() }()
	if err := s.dialect.AuditLock(ctx, tx); err != nil {
		return ev, err
	}
	var lastSeq int64
	var prevHash string
	if err := tx.QueryRowContext(ctx, `SELECT seq, event_hash FROM audit_events ORDER BY seq DESC LIMIT 1`).Scan(&lastSeq, &prevHash); errors.Is(err, sql.ErrNoRows) {
		lastSeq, prevHash = 0, audit.GenesisHash
	} else if err != nil {
		return ev, err
	}
	ev.Seq, ev.PrevHash = lastSeq+1, prevHash
	if ev.CreatedAt == "" {
		ev.CreatedAt = time.Now().UTC().Format(audit.TimestampFormat)
	} else if ts, err := time.Parse(time.RFC3339Nano, ev.CreatedAt); err == nil {
		ev.CreatedAt = ts.UTC().Format(audit.TimestampFormat)
	}
	if ev.EventHash, err = audit.ComputeEventHash(ev, s.hmacKey); err != nil {
		return ev, err
	}
	if _, err := tx.ExecContext(ctx, s.q(`INSERT INTO audit_events (seq, event_id, actor_id, action, resource_type, resource_id, summary, metadata_json, prev_hash, event_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?)`),
		ev.Seq, ev.EventID, ev.ActorID, ev.Action, ev.ResourceType, ev.ResourceID, ev.Summary, ev.MetadataJSON, ev.PrevHash, ev.EventHash, ev.CreatedAt); err != nil {
		return ev, err
	}
	if err := tx.Commit(); err != nil {
		return ev, err
	}
	if ev.Seq == 1 || (s.verifiedClean && ev.Seq == s.verifiedSeq+1) {
		s.verifiedSeq, s.verifiedHash, s.verifiedClean = ev.Seq, ev.EventHash, true
	}
	return ev, nil
}
func (s *Store) auditCols() string {
	return `seq, event_id, actor_id, action, resource_type, resource_id, summary, ` + s.textCast("metadata_json") + `, prev_hash, event_hash, created_at`
}
func scanAudit(r rowScanner) (audit.Event, error) {
	var ev audit.Event
	var ts flexTime
	err := r.Scan(&ev.Seq, &ev.EventID, &ev.ActorID, &ev.Action, &ev.ResourceType, &ev.ResourceID, &ev.Summary, &ev.MetadataJSON, &ev.PrevHash, &ev.EventHash, &ts)
	if ts.Valid {
		ev.CreatedAt = ts.T.UTC().Format(audit.TimestampFormat)
	}
	return ev, err
}
func (s *Store) GetAuditEvent(ctx context.Context, seq int64) (*audit.Event, error) {
	return queryOne(ctx, s.db, s.q(`SELECT `+s.auditCols()+` FROM audit_events WHERE seq = ?`), scanAudit, seq)
}

func (s *Store) ListAuditEvents(ctx context.Context, limit int) ([]audit.Event, error) {
	q := `SELECT ` + s.auditCols() + ` FROM audit_events`
	if limit > 0 {
		return queryAll(ctx, s.db, s.q(q+` ORDER BY seq DESC LIMIT ?`), scanAudit, limit)
	}
	return queryAll(ctx, s.db, q+` ORDER BY seq ASC`, scanAudit)
}
func (s *Store) VerifyAuditChain(ctx context.Context) error {
	return s.verifyAuditFrom(ctx, 0, audit.GenesisHash)
}
func (s *Store) VerifyAuditChainFast(ctx context.Context) error {
	s.auditMu.Lock()
	clean, fromSeq, fromHash := s.verifiedClean, s.verifiedSeq, s.verifiedHash
	s.auditMu.Unlock()
	if clean && fromSeq > 0 && s.verifyAuditFrom(ctx, fromSeq, fromHash) == nil {
		return nil
	}
	return s.VerifyAuditChain(ctx)
}
func (s *Store) verifyAuditFrom(ctx context.Context, afterSeq int64, prevHash string) error {
	rows, err := s.db.QueryContext(ctx, s.q(`SELECT `+s.auditCols()+` FROM audit_events WHERE seq > ? ORDER BY seq ASC`), afterSeq)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	expSeq, expPrev := afterSeq+1, prevHash
	for rows.Next() {
		ev, err := scanAudit(rows)
		if err != nil {
			return err
		}
		if ev.Seq != expSeq || ev.PrevHash != expPrev {
			s.setAuditWatermark(0, "", false)
			return fmt.Errorf("audit chain sequence/prevHash mismatch at seq %d", ev.Seq)
		}
		if expHash, err := audit.ComputeEventHash(ev, s.hmacKey); err != nil || !hash.ConstantTimeEqual(ev.EventHash, expHash) {
			s.setAuditWatermark(0, "", false)
			return fmt.Errorf("audit chain tamper detected at seq %d", ev.Seq)
		}
		expSeq, expPrev = expSeq+1, ev.EventHash
	}
	if err := rows.Err(); err != nil {
		return err
	}
	s.setAuditWatermark(expSeq-1, expPrev, true)
	return nil
}
func (s *Store) setAuditWatermark(seq int64, h string, clean bool) {
	s.auditMu.Lock()
	s.verifiedSeq, s.verifiedHash, s.verifiedClean = seq, h, clean
	s.auditMu.Unlock()
}

func (s *Store) revokeByID(ctx context.Context, table, evType, id string) error {
	res, err := s.db.ExecContext(ctx, s.q(`UPDATE `+table+` SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?`), s.timeArg(time.Now().UTC()), id)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err == nil && n == 0 {
		return store.ErrNotFound
	}
	s.bump(ctx, evType, "", "", id)
	return nil
}

func (s *Store) deleteByID(ctx context.Context, table, evType, id string) error {
	res, err := s.db.ExecContext(ctx, s.q(`DELETE FROM `+table+` WHERE id = ?`), id)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err == nil && n == 0 {
		return store.ErrNotFound
	}
	s.bump(ctx, evType, "", "", id)
	return nil
}

func (s *Store) ListAuthorTokens(ctx context.Context, accountID string) ([]store.AuthorTokenRecord, error) {
	q := `SELECT id, account_id, name, prefix, revoked_at, expires_at, created_at FROM author_tokens`
	var args []any
	if accountID != "" {
		q += ` WHERE account_id = ?`
		args = append(args, accountID)
	}
	return queryAll(ctx, s.db, s.q(q+` ORDER BY created_at DESC`), func(r rowScanner) (store.AuthorTokenRecord, error) {
		var tok store.AuthorTokenRecord
		var rev, exp, cAt flexTime
		err := r.Scan(&tok.ID, &tok.AccountID, &tok.Name, &tok.Prefix, &rev, &exp, &cAt)
		tok.RevokedAt, tok.ExpiresAt, tok.CreatedAt = rev.Ptr(), exp.Ptr(), cAt.T
		return tok, err
	}, args...)
}

func (s *Store) RevokeAuthorToken(ctx context.Context, id string) error {
	return s.revokeByID(ctx, "author_tokens", "account.token_revoked", id)
}

func (s *Store) RevokeConsumerCredential(ctx context.Context, id string) error {
	return s.revokeByID(ctx, "consumer_credentials", "consumer.credential_revoked", id)
}

func (s *Store) RevokeBinding(ctx context.Context, id string) error {
	return s.revokeByID(ctx, "access_bindings", "binding.revoked", id)
}

func (s *Store) UpsertRole(ctx context.Context, r store.RoleRecord) error {
	permsJSON, err := marshalSlice(r.Permissions)
	if err != nil {
		return err
	}
	now := s.timeArg(time.Now().UTC())
	return s.execBump(ctx, "role.upserted", "", "", r.ID, `
		INSERT INTO custom_roles (id, name, description, permissions_json, created_by, created_at, updated_at)
		VALUES (?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description, permissions_json=excluded.permissions_json, updated_at=excluded.updated_at
	`, r.ID, r.Name, r.Description, permsJSON, defStr(r.CreatedBy, "system"), now, now)
}

func (s *Store) ListRoles(ctx context.Context) ([]store.RoleRecord, error) {
	return queryAll(ctx, s.db, `SELECT id, name, description, `+s.textCast("permissions_json")+`, created_by, created_at, updated_at FROM custom_roles ORDER BY id ASC`, func(r rowScanner) (store.RoleRecord, error) {
		var rec store.RoleRecord
		var permsStr string
		var cAt, uAt flexTime
		err := r.Scan(&rec.ID, &rec.Name, &rec.Description, &permsStr, &rec.CreatedBy, &cAt, &uAt)
		_ = json.Unmarshal([]byte(permsStr), &rec.Permissions)
		rec.CreatedAt, rec.UpdatedAt = cAt.T, uAt.T
		return rec, err
	})
}

func (s *Store) DeleteRole(ctx context.Context, id string) error {
	return s.deleteByID(ctx, "custom_roles", "role.deleted", id)
}

func (s *Store) UpsertComponent(ctx context.Context, c store.ComponentRecord) error {
	specStr := strings.TrimSpace(string(c.SpecJSON))
	if specStr == "" {
		specStr = "{}"
	}
	now := s.timeArg(time.Now().UTC())
	return s.execBump(ctx, "component.upserted", "", "", c.ID, `
		INSERT INTO api_components (id, kind, name, description, spec_json, created_by, created_at, updated_at)
		VALUES (?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, name=excluded.name, description=excluded.description, spec_json=excluded.spec_json, updated_at=excluded.updated_at
	`, c.ID, c.Kind, c.Name, c.Description, specStr, defStr(c.CreatedBy, "system"), now, now)
}

func (s *Store) compCols() string {
	return `id, kind, name, description, ` + s.textCast("spec_json") + `, created_by, created_at, updated_at`
}

func scanComponent(r rowScanner) (store.ComponentRecord, error) {
	var c store.ComponentRecord
	var specStr string
	var cAt, uAt flexTime
	err := r.Scan(&c.ID, &c.Kind, &c.Name, &c.Description, &specStr, &c.CreatedBy, &cAt, &uAt)
	if specStr == "" {
		specStr = "{}"
	}
	c.SpecJSON, c.CreatedAt, c.UpdatedAt = json.RawMessage(specStr), cAt.T, uAt.T
	return c, err
}

func (s *Store) GetComponent(ctx context.Context, id string) (*store.ComponentRecord, error) {
	return queryOne(ctx, s.db, s.q(`SELECT `+s.compCols()+` FROM api_components WHERE id = ?`), scanComponent, id)
}

func (s *Store) ListComponents(ctx context.Context, kind string) ([]store.ComponentRecord, error) {
	q := `SELECT ` + s.compCols() + ` FROM api_components`
	var args []any
	if kind != "" {
		q += ` WHERE kind = ?`
		args = append(args, kind)
	}
	return queryAll(ctx, s.db, s.q(q+` ORDER BY updated_at DESC, id ASC`), scanComponent, args...)
}

func (s *Store) DeleteComponent(ctx context.Context, id string) error {
	return s.deleteByID(ctx, "api_components", "component.deleted", id)
}

func (s *Store) UpsertWebhook(ctx context.Context, w store.WebhookRecord) error {
	eventsJSON, err := marshalSlice(w.Events)
	if err != nil {
		return err
	}
	sealed := ""
	if strings.TrimSpace(w.Secret) != "" {
		sealed, err = s.keyRing.Encrypt([]byte(w.Secret))
		if err != nil {
			return err
		}
	}
	now := s.timeArg(time.Now().UTC())
	return s.execBump(ctx, "webhook.upserted", "", "", w.ID, `
		INSERT INTO webhooks (id, name, url, events_json, encrypted_secret, enabled, created_by, created_at, updated_at)
		VALUES (?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, url=excluded.url, events_json=excluded.events_json,
			encrypted_secret=COALESCE(NULLIF(excluded.encrypted_secret, ''), webhooks.encrypted_secret),
			enabled=excluded.enabled, updated_at=excluded.updated_at
	`, w.ID, w.Name, w.URL, eventsJSON, sealed, w.Enabled, defStr(w.CreatedBy, "system"), now, now)
}

func (s *Store) webhookCols() string {
	return `id, name, url, ` + s.textCast("events_json") + `, encrypted_secret, enabled, created_by, created_at, updated_at`
}

func scanWebhook(decryptFn func(string) ([]byte, string, error)) func(rowScanner) (store.WebhookRecord, error) {
	return func(r rowScanner) (store.WebhookRecord, error) {
		var w store.WebhookRecord
		var evStr, encSecret string
		var cAt, uAt flexTime
		err := r.Scan(&w.ID, &w.Name, &w.URL, &evStr, &encSecret, &w.Enabled, &w.CreatedBy, &cAt, &uAt)
		if err != nil {
			return w, err
		}
		if evStr != "" {
			_ = json.Unmarshal([]byte(evStr), &w.Events)
		}
		w.HasSecret = encSecret != ""
		w.CreatedAt, w.UpdatedAt = cAt.T, uAt.T
		if decryptFn != nil && encSecret != "" {
			plain, _, dErr := decryptFn(encSecret)
			if dErr != nil {
				return w, fmt.Errorf("decrypt webhook %q secret: %w", w.ID, dErr)
			}
			w.Secret = string(plain)
		}
		return w, nil
	}
}

func (s *Store) GetWebhook(ctx context.Context, id string) (*store.WebhookRecord, error) {
	return queryOne(ctx, s.db, s.q(`SELECT `+s.webhookCols()+` FROM webhooks WHERE id = ?`), scanWebhook(s.keyRing.Decrypt), id)
}

func (s *Store) ListWebhooks(ctx context.Context) ([]store.WebhookRecord, error) {
	return queryAll(ctx, s.db, `SELECT `+s.webhookCols()+` FROM webhooks ORDER BY id ASC`, scanWebhook(nil))
}

func (s *Store) DeleteWebhook(ctx context.Context, id string) error {
	return s.deleteByID(ctx, "webhooks", "webhook.deleted", id)
}

func (s *Store) ClaimWebhookDelivery(ctx context.Context, rec store.WebhookDeliveryRecord, now, leaseUntil time.Time) (bool, error) {
	if rec.DeliveryKey == "" || rec.WebhookID == "" || rec.EventID == "" {
		return false, berr.New(berr.CodeValidationFailed, "webhook delivery key, webhook ID and event ID are required")
	}
	res, err := s.db.ExecContext(ctx, s.q(`
		INSERT INTO webhook_deliveries
			(delivery_key, webhook_id, event_id, event_type, status, attempts, lease_owner, lease_until, created_at, updated_at)
		VALUES (?, ?, ?, ?, 'inflight', 1, ?, ?, ?, ?)
		ON CONFLICT(delivery_key) DO NOTHING`),
		rec.DeliveryKey, rec.WebhookID, rec.EventID, rec.EventType, rec.Owner,
		s.timeArg(leaseUntil), s.timeArg(now), s.timeArg(now))
	if err != nil {
		return false, err
	}
	if n, _ := res.RowsAffected(); n == 1 {
		return true, nil
	}
	res, err = s.db.ExecContext(ctx, s.q(`
		UPDATE webhook_deliveries
		SET status = 'inflight', attempts = attempts + 1, lease_owner = ?, lease_until = ?, updated_at = ?
		WHERE delivery_key = ? AND status <> 'delivered'
			AND (lease_until IS NULL OR lease_until < ?)`),
		rec.Owner, s.timeArg(leaseUntil), s.timeArg(now), rec.DeliveryKey, s.timeArg(now))
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n == 1, nil
}

func (s *Store) CompleteWebhookDelivery(ctx context.Context, deliveryKey, owner, status string, now time.Time) error {
	if status != "delivered" && status != "failed" {
		return berr.New(berr.CodeValidationFailed, "webhook delivery status must be delivered or failed")
	}
	_, err := s.db.ExecContext(ctx, s.q(`
		UPDATE webhook_deliveries
		SET status = ?, lease_owner = '', lease_until = NULL, updated_at = ?
		WHERE delivery_key = ? AND lease_owner = ?`),
		status, s.timeArg(now), deliveryKey, owner)
	return err
}

func (s *Store) PruneWebhookDeliveries(ctx context.Context, before time.Time) (int, error) {
	res, err := s.db.ExecContext(ctx, s.q(`DELETE FROM webhook_deliveries WHERE updated_at < ?`), s.timeArg(before))
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	return int(n), nil
}
