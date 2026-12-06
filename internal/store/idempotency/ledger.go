package idempotency

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// State represents the 3-state + aborted write idempotency machine.
type State string

const (
	StateInFlight  State = "IN_FLIGHT"
	StateCompleted State = "COMPLETED"
	StateUncertain State = "UNCERTAIN"
	StateAborted   State = "ABORTED"
)

type ClaimStatus string

const (
	ClaimAcquired  ClaimStatus = "acquired"
	ClaimCompleted ClaimStatus = "completed"
)

type ClaimRequest struct {
	DatasourceID string
	APIID        string
	Key          string
	Fingerprint  string
	LeaseOwner   string
	LeaseTTL     time.Duration
}

type ClaimResult struct {
	Status         ClaimStatus
	ResponseStatus int
	ResponseJSON   json.RawMessage
}

// Ledger persists cross-instance write idempotency leases in PostgreSQL 16 or SQLite.
type Ledger struct {
	pgPool *pgxpool.Pool
	sqDB   *sql.DB
	sqMu   sync.Mutex
}

func NewPostgresLedger(pool *pgxpool.Pool) *Ledger {
	return &Ledger{pgPool: pool}
}

func NewSQLiteLedger(db *sql.DB) *Ledger {
	return &Ledger{sqDB: db}
}

// Claim atomically acquires an IN_FLIGHT lease or returns a completed replay.
// Expired IN_FLIGHT leases transition to UNCERTAIN and fail closed with 409 BASTION_IDEMPOTENCY_UNCERTAIN.
func (l *Ledger) Claim(ctx context.Context, req ClaimRequest) (ClaimResult, error) {
	if req.LeaseTTL <= 0 {
		req.LeaseTTL = 30 * time.Second
	}
	if req.LeaseOwner == "" {
		req.LeaseOwner = "bastion-instance"
	}
	if l.pgPool != nil {
		return l.claimPG(ctx, req)
	}
	if l.sqDB != nil {
		return l.claimSQLite(ctx, req)
	}
	return ClaimResult{}, berr.New(berr.CodeDatasourceUnavailable, "Idempotency ledger is not initialized")
}

func (l *Ledger) Complete(ctx context.Context, dsID, apiID, key string, status int, responseJSON json.RawMessage) error {
	if len(responseJSON) == 0 {
		responseJSON = json.RawMessage(`{}`)
	}
	if l.pgPool != nil {
		_, err := l.pgPool.Exec(ctx, `
			UPDATE write_idempotency
			SET state = 'COMPLETED',
				response_status = $4,
				response_json = $5::jsonb,
				error_code = NULL,
				updated_at = NOW()
			WHERE datasource_id = $1 AND api_id = $2 AND idempotency_key = $3
		`, dsID, apiID, key, status, string(responseJSON))
		return err
	}
	l.sqMu.Lock()
	defer l.sqMu.Unlock()
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := l.sqDB.ExecContext(ctx, `
		UPDATE write_idempotency
		SET state = 'COMPLETED',
			response_status = ?,
			response_json = ?,
			error_code = NULL,
			updated_at = ?
		WHERE datasource_id = ? AND api_id = ? AND idempotency_key = ?
	`, status, string(responseJSON), now, dsID, apiID, key)
	return err
}

func (l *Ledger) Abort(ctx context.Context, dsID, apiID, key, errCode string) error {
	if l.pgPool != nil {
		_, err := l.pgPool.Exec(ctx, `
			UPDATE write_idempotency
			SET state = 'ABORTED',
				error_code = $4,
				updated_at = NOW()
			WHERE datasource_id = $1 AND api_id = $2 AND idempotency_key = $3 AND state = 'IN_FLIGHT'
		`, dsID, apiID, key, errCode)
		return err
	}
	l.sqMu.Lock()
	defer l.sqMu.Unlock()
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := l.sqDB.ExecContext(ctx, `
		UPDATE write_idempotency
		SET state = 'ABORTED',
			error_code = ?,
			updated_at = ?
		WHERE datasource_id = ? AND api_id = ? AND idempotency_key = ? AND state = 'IN_FLIGHT'
	`, errCode, now, dsID, apiID, key)
	return err
}

func (l *Ledger) MarkUncertain(ctx context.Context, dsID, apiID, key, errCode string) error {
	if l.pgPool != nil {
		_, err := l.pgPool.Exec(ctx, `
			UPDATE write_idempotency
			SET state = 'UNCERTAIN',
				error_code = $4,
				updated_at = NOW()
			WHERE datasource_id = $1 AND api_id = $2 AND idempotency_key = $3
		`, dsID, apiID, key, errCode)
		return err
	}
	l.sqMu.Lock()
	defer l.sqMu.Unlock()
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := l.sqDB.ExecContext(ctx, `
		UPDATE write_idempotency
		SET state = 'UNCERTAIN',
			error_code = ?,
			updated_at = ?
		WHERE datasource_id = ? AND api_id = ? AND idempotency_key = ?
	`, errCode, now, dsID, apiID, key)
	return err
}

func (l *Ledger) claimPG(ctx context.Context, req ClaimRequest) (ClaimResult, error) {
	tx, err := l.pgPool.Begin(ctx)
	if err != nil {
		return ClaimResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Begin PG idempotency claim: %v", err), map[string]any{"retry": true})
	}
	defer func() { _ = tx.Rollback(context.Background()) }()

	expiresAt := time.Now().UTC().Add(req.LeaseTTL)
	tag, err := tx.Exec(ctx, `
		INSERT INTO write_idempotency (datasource_id, api_id, idempotency_key, request_fingerprint, state, lease_owner, lease_expires_at)
		VALUES ($1, $2, $3, $4, 'IN_FLIGHT', $5, $6)
		ON CONFLICT (datasource_id, api_id, idempotency_key) DO NOTHING
	`, req.DatasourceID, req.APIID, req.Key, req.Fingerprint, req.LeaseOwner, expiresAt)
	if err != nil {
		return ClaimResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Insert PG idempotency lease: %v", err))
	}
	if tag.RowsAffected() == 1 {
		if err := tx.Commit(ctx); err != nil {
			return ClaimResult{}, err
		}
		return ClaimResult{Status: ClaimAcquired}, nil
	}

	// Row already exists: lock it exclusively FOR UPDATE and evaluate state machine.
	var fp, stateStr string
	var leaseExp time.Time
	var respStatus *int
	var respJSON *string
	err = tx.QueryRow(ctx, `
		SELECT request_fingerprint, state, lease_expires_at, response_status, response_json::text
		FROM write_idempotency
		WHERE datasource_id = $1 AND api_id = $2 AND idempotency_key = $3
		FOR UPDATE
	`, req.DatasourceID, req.APIID, req.Key).Scan(&fp, &stateStr, &leaseExp, &respStatus, &respJSON)
	if errors.Is(err, pgx.ErrNoRows) {
		return ClaimResult{}, berr.New(berr.CodeIdempotencyInProgress, "Concurrent idempotency state transition in progress", map[string]any{"retry": true})
	}
	if err != nil {
		return ClaimResult{}, err
	}

	if fp != req.Fingerprint {
		return ClaimResult{}, berr.New(berr.CodeValidationFailed, "Idempotency-Key reuse with different SQL or parameters is not permitted")
	}

	switch State(stateStr) {
	case StateCompleted:
		if err := tx.Commit(ctx); err != nil {
			return ClaimResult{}, err
		}
		st := 200
		if respStatus != nil {
			st = *respStatus
		}
		var raw json.RawMessage
		if respJSON != nil {
			raw = json.RawMessage(*respJSON)
		}
		return ClaimResult{Status: ClaimCompleted, ResponseStatus: st, ResponseJSON: raw}, nil

	case StateAborted:
		if _, err := tx.Exec(ctx, `
			UPDATE write_idempotency
			SET state = 'IN_FLIGHT',
				lease_owner = $4,
				lease_expires_at = $5,
				error_code = NULL,
				updated_at = NOW()
			WHERE datasource_id = $1 AND api_id = $2 AND idempotency_key = $3
		`, req.DatasourceID, req.APIID, req.Key, req.LeaseOwner, expiresAt); err != nil {
			return ClaimResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return ClaimResult{}, err
		}
		return ClaimResult{Status: ClaimAcquired}, nil

	case StateInFlight:
		if leaseExp.After(time.Now().UTC()) {
			_ = tx.Commit(ctx)
			return ClaimResult{}, berr.New(
				berr.CodeIdempotencyInProgress,
				"A write request with this Idempotency-Key is currently in progress",
				map[string]any{"retry": true},
			).WithRemediation("retry_later", "Wait briefly and retry with the same Idempotency-Key.", true)
		}
		// Expired IN_FLIGHT lease: business commit outcome is unknown -> transition to UNCERTAIN (fail closed!).
		if _, err := tx.Exec(ctx, `
			UPDATE write_idempotency
			SET state = 'UNCERTAIN',
				error_code = $4,
				updated_at = NOW()
			WHERE datasource_id = $1 AND api_id = $2 AND idempotency_key = $3
		`, req.DatasourceID, req.APIID, req.Key, berr.CodeIdempotencyUncertain); err != nil {
			return ClaimResult{}, err
		}
		_ = tx.Commit(ctx)
		return ClaimResult{}, berr.New(
			berr.CodeIdempotencyUncertain,
			"Previous write lease expired before completion confirmation; refusing automatic replay to prevent duplicate mutation",
			map[string]any{"retry": false},
		).WithRemediation("reconcile_write", "Inspect target database state and audit log before issuing a new Idempotency-Key.", false)

	case StateUncertain:
		_ = tx.Commit(ctx)
		return ClaimResult{}, berr.New(
			berr.CodeIdempotencyUncertain,
			"Write idempotency state is UNCERTAIN after prior incomplete execution; refusing automatic replay",
			map[string]any{"retry": false},
		).WithRemediation("reconcile_write", "Inspect target database state and audit log before issuing a new Idempotency-Key.", false)

	default:
		return ClaimResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Unknown idempotency state %q", stateStr))
	}
}

func (l *Ledger) claimSQLite(ctx context.Context, req ClaimRequest) (ClaimResult, error) {
	l.sqMu.Lock()
	defer l.sqMu.Unlock()

	tx, err := l.sqDB.BeginTx(ctx, nil)
	if err != nil {
		return ClaimResult{}, err
	}
	defer func() { _ = tx.Rollback() }()

	now := time.Now().UTC()
	nowStr := now.Format(time.RFC3339Nano)
	expStr := now.Add(req.LeaseTTL).Format(time.RFC3339Nano)

	res, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO write_idempotency
			(datasource_id, api_id, idempotency_key, request_fingerprint, state, lease_owner, lease_expires_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, 'IN_FLIGHT', ?, ?, ?, ?)
	`, req.DatasourceID, req.APIID, req.Key, req.Fingerprint, req.LeaseOwner, expStr, nowStr, nowStr)
	if err != nil {
		return ClaimResult{}, err
	}
	if n, _ := res.RowsAffected(); n == 1 {
		if err := tx.Commit(); err != nil {
			return ClaimResult{}, err
		}
		return ClaimResult{Status: ClaimAcquired}, nil
	}

	var fp, stateStr, leaseExpStr string
	var respStatus sql.NullInt64
	var respJSON sql.NullString
	err = tx.QueryRowContext(ctx, `
		SELECT request_fingerprint, state, lease_expires_at, response_status, response_json
		FROM write_idempotency
		WHERE datasource_id = ? AND api_id = ? AND idempotency_key = ?
	`, req.DatasourceID, req.APIID, req.Key).Scan(&fp, &stateStr, &leaseExpStr, &respStatus, &respJSON)
	if err != nil {
		return ClaimResult{}, err
	}

	if fp != req.Fingerprint {
		return ClaimResult{}, berr.New(berr.CodeValidationFailed, "Idempotency-Key reuse with different SQL or parameters is not permitted")
	}

	switch State(stateStr) {
	case StateCompleted:
		_ = tx.Commit()
		st := 200
		if respStatus.Valid {
			st = int(respStatus.Int64)
		}
		var raw json.RawMessage
		if respJSON.Valid {
			raw = json.RawMessage(respJSON.String)
		}
		return ClaimResult{Status: ClaimCompleted, ResponseStatus: st, ResponseJSON: raw}, nil

	case StateAborted:
		if _, err := tx.ExecContext(ctx, `
			UPDATE write_idempotency
			SET state = 'IN_FLIGHT', lease_owner = ?, lease_expires_at = ?, error_code = NULL, updated_at = ?
			WHERE datasource_id = ? AND api_id = ? AND idempotency_key = ?
		`, req.LeaseOwner, expStr, nowStr, req.DatasourceID, req.APIID, req.Key); err != nil {
			return ClaimResult{}, err
		}
		if err := tx.Commit(); err != nil {
			return ClaimResult{}, err
		}
		return ClaimResult{Status: ClaimAcquired}, nil

	case StateInFlight:
		leaseExp, _ := time.Parse(time.RFC3339Nano, leaseExpStr)
		if leaseExp.After(now) {
			_ = tx.Commit()
			return ClaimResult{}, berr.New(
				berr.CodeIdempotencyInProgress,
				"A write request with this Idempotency-Key is currently in progress",
				map[string]any{"retry": true},
			)
		}
		_, _ = tx.ExecContext(ctx, `
			UPDATE write_idempotency
			SET state = 'UNCERTAIN', error_code = ?, updated_at = ?
			WHERE datasource_id = ? AND api_id = ? AND idempotency_key = ?
		`, berr.CodeIdempotencyUncertain, nowStr, req.DatasourceID, req.APIID, req.Key)
		_ = tx.Commit()
		return ClaimResult{}, berr.New(
			berr.CodeIdempotencyUncertain,
			"Previous write lease expired before completion confirmation; refusing automatic replay to prevent duplicate mutation",
			map[string]any{"retry": false},
		)

	case StateUncertain:
		_ = tx.Commit()
		return ClaimResult{}, berr.New(
			berr.CodeIdempotencyUncertain,
			"Write idempotency state is UNCERTAIN after prior incomplete execution; refusing automatic replay",
			map[string]any{"retry": false},
		)

	default:
		return ClaimResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Unknown idempotency state %q", stateStr))
	}
}
