package idempotency

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqldialect"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
)

type State string
type ClaimStatus string

const (
	StateInFlight  State = "IN_FLIGHT"
	StateCompleted State = "COMPLETED"
	StateUncertain State = "UNCERTAIN"
	StateAborted   State = "ABORTED"

	ClaimAcquired  ClaimStatus = "acquired"
	ClaimCompleted ClaimStatus = "completed"
)

// DefaultLeaseTTL is how long an in-flight claim stays owned when the claim
// does not set its own TTL.
const DefaultLeaseTTL = 30 * time.Second

type ClaimRequest struct {
	DatasourceID, APIID, Key, Fingerprint, LeaseOwner string
	LeaseTTL                                          time.Duration
}

type ClaimResult struct {
	Status         ClaimStatus
	ResponseStatus int
	ResponseJSON   json.RawMessage
}

type Ledger struct {
	db      *sql.DB
	closeDB bool
	dialect sqldialect.Dialect
	mu      sync.Mutex
}

func NewPostgresLedger(pool *pgxpool.Pool) *Ledger {
	if pool == nil {
		return &Ledger{}
	}
	return &Ledger{db: stdlib.OpenDBFromPool(pool), closeDB: true, dialect: sqldialect.PGDialect{}}
}
func NewSQLiteLedger(db *sql.DB) *Ledger { return &Ledger{db: db, dialect: sqldialect.SQLiteDialect{}} }

// Close releases the underlying *sql.DB wrapper when owned by the ledger.
func (l *Ledger) Close() error {
	if l != nil && l.closeDB && l.db != nil {
		return l.db.Close()
	}
	return nil
}

func (l *Ledger) q(q string) string { return l.dialect.Rebind(q) }
func (l *Ledger) jsonCast(ph string) string {
	if l.dialect.IsPG() {
		return ph + "::jsonb"
	}
	return ph
}
func (l *Ledger) textCast(c string) string {
	if l.dialect.IsPG() {
		return c + "::text"
	}
	return c
}
func (l *Ledger) timeArg(t time.Time) any {
	if l.dialect.IsPG() {
		return t.UTC()
	}
	return t.UTC().Format(store.StorageTimeFmt)
}
func (l *Ledger) lockSQLite() func() {
	if l.dialect != nil && !l.dialect.IsPG() {
		l.mu.Lock()
		return l.mu.Unlock
	}
	return func() {}
}

type rowQueryer interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// dbNow reads the clock that owns lease timestamps. On PostgreSQL multiple
// replicas share the database clock so app-host clock skew cannot expire or
// extend a live lease; on SQLite the local clock is the single clock domain.
func (l *Ledger) dbNow(ctx context.Context, q rowQueryer) (time.Time, error) {
	if l.dialect != nil && l.dialect.IsPG() {
		var now time.Time
		if err := q.QueryRowContext(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
			return time.Time{}, err
		}
		return now.UTC(), nil
	}
	return time.Now().UTC(), nil
}

func (l *Ledger) Claim(ctx context.Context, req ClaimRequest) (ClaimResult, error) {
	if l.db == nil || l.dialect == nil {
		return ClaimResult{}, berr.New(berr.CodeDatasourceUnavailable, "Idempotency ledger is not initialized")
	}
	if req.LeaseTTL <= 0 {
		req.LeaseTTL = DefaultLeaseTTL
	}
	if req.LeaseOwner == "" {
		// A shared owner name would let one replica complete or abort another's lease.
		return ClaimResult{}, berr.New(berr.CodeExecutionFailed, "Idempotency claim requires a lease owner")
	}
	defer l.lockSQLite()()
	tx, err := l.db.BeginTx(ctx, nil)
	if err != nil {
		return ClaimResult{}, berr.Internal(berr.CodeDatasourceUnavailable, "Begin idempotency claim", err, map[string]any{"retry": true})
	}
	defer func() { _ = tx.Rollback() }()

	now, err := l.dbNow(ctx, tx)
	if err != nil {
		return ClaimResult{}, berr.Internal(berr.CodeDatasourceUnavailable, "Read idempotency clock", err)
	}
	exp := now.Add(req.LeaseTTL)
	res, err := tx.ExecContext(ctx, l.q(`
		INSERT INTO write_idempotency (datasource_id, api_id, idempotency_key, request_fingerprint, state, lease_owner, lease_expires_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, 'IN_FLIGHT', ?, ?, ?, ?) ON CONFLICT (datasource_id, api_id, idempotency_key) DO NOTHING
	`), req.DatasourceID, req.APIID, req.Key, req.Fingerprint, req.LeaseOwner, l.timeArg(exp), l.timeArg(now), l.timeArg(now))
	if err != nil {
		return ClaimResult{}, berr.Internal(berr.CodeExecutionFailed, "Insert idempotency lease", err)
	}
	if n, _ := res.RowsAffected(); n == 1 {
		return ClaimResult{Status: ClaimAcquired}, tx.Commit()
	}

	sel := `SELECT request_fingerprint, state, lease_expires_at, response_status, ` + l.textCast("response_json") + ` FROM write_idempotency WHERE datasource_id = ? AND api_id = ? AND idempotency_key = ?`
	if l.dialect.IsPG() {
		sel += ` FOR UPDATE`
	}
	var fp, stateStr string
	var leaseExpRaw any
	var respStatus sql.NullInt64
	var respJSON sql.NullString
	if err := tx.QueryRowContext(ctx, l.q(sel), req.DatasourceID, req.APIID, req.Key).Scan(&fp, &stateStr, &leaseExpRaw, &respStatus, &respJSON); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ClaimResult{}, berr.New(berr.CodeIdempotencyInProgress, "Concurrent idempotency transition in progress", map[string]any{"retry": true})
		}
		return ClaimResult{}, err
	}
	if fp != req.Fingerprint {
		return ClaimResult{}, berr.New(berr.CodeValidationFailed, "Idempotency-Key reuse with different SQL or parameters is not permitted")
	}
	switch State(stateStr) {
	case StateCompleted:
		if err := tx.Commit(); err != nil {
			return ClaimResult{}, err
		}
		st := 200
		if respStatus.Valid {
			st = int(respStatus.Int64)
		}
		return ClaimResult{Status: ClaimCompleted, ResponseStatus: st, ResponseJSON: json.RawMessage(respJSON.String)}, nil
	case StateAborted:
		if _, err := tx.ExecContext(ctx, l.q(`UPDATE write_idempotency SET state='IN_FLIGHT', lease_owner=?, lease_expires_at=?, error_code=NULL, updated_at=? WHERE datasource_id=? AND api_id=? AND idempotency_key=?`),
			req.LeaseOwner, l.timeArg(exp), l.timeArg(now), req.DatasourceID, req.APIID, req.Key); err != nil {
			return ClaimResult{}, err
		}
		return ClaimResult{Status: ClaimAcquired}, tx.Commit()
	case StateInFlight:
		if leaseExp, ok, _ := store.ParseTime(leaseExpRaw); ok && leaseExp.After(now) {
			if err := tx.Commit(); err != nil {
				return ClaimResult{}, err
			}
			return ClaimResult{}, berr.New(berr.CodeIdempotencyInProgress, "A write request with this Idempotency-Key is currently in progress", map[string]any{"retry": true}).
				WithRemediation("retry_later", "Wait briefly and retry with the same Idempotency-Key.", true)
		}
		if _, err := tx.ExecContext(ctx, l.q(`UPDATE write_idempotency SET state='UNCERTAIN', error_code=?, updated_at=? WHERE datasource_id=? AND api_id=? AND idempotency_key=? AND state='IN_FLIGHT'`),
			berr.CodeIdempotencyUncertain, l.timeArg(now), req.DatasourceID, req.APIID, req.Key); err != nil {
			return ClaimResult{}, err
		}
		_ = tx.Commit()
		return ClaimResult{}, uncertainErr("Previous write lease expired before completion confirmation; refusing automatic replay to prevent duplicate mutation")
	case StateUncertain:
		_ = tx.Commit()
		return ClaimResult{}, uncertainErr("Write idempotency state is UNCERTAIN after prior incomplete execution; refusing automatic replay")
	default:
		return ClaimResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Unknown idempotency state %q", stateStr))
	}
}

// Renew extends the lease of an IN_FLIGHT write while it is still owned by
// leaseOwner. It returns (false, nil) when the lease is no longer owned or has
// already left IN_FLIGHT, so callers can stop heartbeating without treating a
// completed/aborted write as a database failure.
func (l *Ledger) Renew(ctx context.Context, dsID, apiID, key, leaseOwner string, ttl time.Duration) (bool, error) {
	if l.db == nil || l.dialect == nil || leaseOwner == "" {
		return false, nil
	}
	if ttl <= 0 {
		ttl = DefaultLeaseTTL
	}
	defer l.lockSQLite()()
	now, err := l.dbNow(ctx, l.db)
	if err != nil {
		return false, err
	}
	exp := now.Add(ttl)
	res, err := l.db.ExecContext(ctx, l.q(`UPDATE write_idempotency SET lease_expires_at=?, updated_at=? WHERE datasource_id=? AND api_id=? AND idempotency_key=? AND state='IN_FLIGHT' AND lease_owner=?`),
		l.timeArg(exp), l.timeArg(now), dsID, apiID, key, leaseOwner)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n == 1, nil
}

func uncertainErr(msg string) error {
	return berr.New(berr.CodeIdempotencyUncertain, msg, map[string]any{"retry": false}).
		WithRemediation("reconcile_write", "Inspect target database state and audit log before issuing a new Idempotency-Key.", false)
}

func (l *Ledger) Complete(ctx context.Context, dsID, apiID, key string, status int, responseJSON json.RawMessage, leaseOwner ...string) error {
	if len(responseJSON) == 0 {
		responseJSON = json.RawMessage(`{}`)
	}
	return l.transition(ctx, dsID, apiID, key, leaseOwner, `state='COMPLETED', response_status=?, response_json=`+l.jsonCast("?")+`, error_code=NULL, updated_at=?`, true, status, string(responseJSON), l.timeArg(time.Now().UTC()))
}
func (l *Ledger) Abort(ctx context.Context, dsID, apiID, key, errCode string, leaseOwner ...string) error {
	return l.transition(ctx, dsID, apiID, key, leaseOwner, `state='ABORTED', error_code=?, updated_at=?`, true, errCode, l.timeArg(time.Now().UTC()))
}
func (l *Ledger) MarkUncertain(ctx context.Context, dsID, apiID, key, errCode string, leaseOwner ...string) error {
	return l.transition(ctx, dsID, apiID, key, leaseOwner, `state='UNCERTAIN', error_code=?, updated_at=?`, false, errCode, l.timeArg(time.Now().UTC()))
}

func (l *Ledger) transition(ctx context.Context, dsID, apiID, key string, leaseOwner []string, setClause string, checkAffected bool, setArgs ...any) error {
	if l.db == nil {
		return nil
	}
	defer l.lockSQLite()()
	where, args := `datasource_id=? AND api_id=? AND idempotency_key=? AND state='IN_FLIGHT'`, append(setArgs, dsID, apiID, key)
	if len(leaseOwner) > 0 && leaseOwner[0] != "" {
		where, args = where+` AND lease_owner=?`, append(args, leaseOwner[0])
	}
	res, err := l.db.ExecContext(ctx, l.q(`UPDATE write_idempotency SET `+setClause+` WHERE `+where), args...)
	if err != nil {
		return err
	}
	if checkAffected {
		if n, _ := res.RowsAffected(); n == 0 {
			return berr.New(berr.CodeIdempotencyUncertain, "Idempotency lease is no longer IN_FLIGHT or owned by this worker")
		}
	}
	return nil
}
