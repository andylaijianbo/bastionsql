package sqlstore

import (
	"context"
	"sort"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// ClaimAlertDedup atomically claims a deduplication key if it is absent or
// expired. It returns true only for the first caller that wins the claim.
func (s *Store) ClaimAlertDedup(ctx context.Context, key string, expiresAt time.Time) (bool, error) {
	if key == "" {
		return false, berr.New(berr.CodeValidationFailed, "alert dedup key is required")
	}
	now := time.Now().UTC()
	_, _ = s.db.ExecContext(ctx, s.q(`DELETE FROM alert_dedup WHERE expires_at <= ?`), s.timeArg(now))
	res, err := s.db.ExecContext(ctx, s.q(`
		INSERT INTO alert_dedup (dedup_key, expires_at)
		VALUES (?, ?)
		ON CONFLICT(dedup_key) DO UPDATE SET expires_at = excluded.expires_at
		WHERE alert_dedup.expires_at <= ?`),
		key, s.timeArg(expiresAt), s.timeArg(now))
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n == 1, nil
}

// EnqueueWebhookOutbox durably stores a domain event for async webhook
// dispatch. Duplicate IDs are ignored so multiple replicas receiving the same
// EventBus notification produce a single outbox row.
func (s *Store) EnqueueWebhookOutbox(ctx context.Context, rec store.WebhookOutboxRecord) error {
	if rec.ID == "" || rec.EventType == "" || rec.PayloadJSON == "" {
		return berr.New(berr.CodeValidationFailed, "webhook outbox id, event type, and payload are required")
	}
	now := time.Now().UTC()
	nextAt := rec.NextAttemptAt
	if nextAt.IsZero() {
		nextAt = now
	}
	createdAt := rec.CreatedAt
	if createdAt.IsZero() {
		createdAt = now
	}
	updatedAt := rec.UpdatedAt
	if updatedAt.IsZero() {
		updatedAt = now
	}
	status := defStr(rec.Status, store.OutboxPending)
	_, err := s.db.ExecContext(ctx, s.q(`
		INSERT INTO webhook_outbox
			(id, event_type, api_id, resource_id, payload_json, status, attempts, next_attempt_at, lease_owner, lease_until, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?)
		ON CONFLICT(id) DO NOTHING`),
		rec.ID, rec.EventType, rec.APIID, rec.ResourceID, rec.PayloadJSON,
		status, rec.Attempts, s.timeArg(nextAt), s.timeArg(createdAt), s.timeArg(updatedAt))
	return err
}

func scanWebhookOutbox(r rowScanner) (store.WebhookOutboxRecord, error) {
	var rec store.WebhookOutboxRecord
	var nextAt, createdAt, updatedAt flexTime
	var leaseUntil flexTime
	err := r.Scan(
		&rec.ID, &rec.EventType, &rec.APIID, &rec.ResourceID, &rec.PayloadJSON,
		&rec.Status, &rec.Attempts, &nextAt, &rec.LeaseOwner, &leaseUntil,
		&createdAt, &updatedAt,
	)
	if err != nil {
		return rec, err
	}
	rec.NextAttemptAt = nextAt.T
	rec.LeaseUntil = leaseUntil.Ptr()
	rec.CreatedAt = createdAt.T
	rec.UpdatedAt = updatedAt.T
	return rec, nil
}

// ClaimWebhookOutbox atomically leases up to limit due pending outbox rows and
// increments their attempt count. PostgreSQL uses FOR UPDATE SKIP LOCKED;
// SQLite uses a single atomic UPDATE ... RETURNING statement.
func (s *Store) ClaimWebhookOutbox(ctx context.Context, owner string, now, leaseUntil time.Time, limit int) ([]store.WebhookOutboxRecord, error) {
	if owner == "" {
		return nil, berr.New(berr.CodeValidationFailed, "webhook outbox lease owner is required")
	}
	if limit <= 0 {
		limit = 1
	}
	var (
		rows []store.WebhookOutboxRecord
		err  error
	)
	if s.dialect.IsPG() {
		rows, err = queryAll(ctx, s.db, s.q(`
			WITH due AS (
				SELECT id FROM webhook_outbox
				WHERE status = ?
					AND next_attempt_at <= ?
					AND (lease_until IS NULL OR lease_until <= ?)
				ORDER BY next_attempt_at ASC, created_at ASC
				LIMIT ?
				FOR UPDATE SKIP LOCKED
			)
			UPDATE webhook_outbox AS o
			SET attempts = o.attempts + 1,
				lease_owner = ?,
				lease_until = ?,
				updated_at = ?
			FROM due
			WHERE o.id = due.id
			RETURNING o.id, o.event_type, o.api_id, o.resource_id, o.payload_json,
				o.status, o.attempts, o.next_attempt_at, o.lease_owner, o.lease_until,
				o.created_at, o.updated_at`),
			scanWebhookOutbox,
			store.OutboxPending, s.timeArg(now), s.timeArg(now), limit,
			owner, s.timeArg(leaseUntil), s.timeArg(now))
	} else {
		rows, err = queryAll(ctx, s.db, `
			UPDATE webhook_outbox
			SET attempts = attempts + 1,
				lease_owner = ?,
				lease_until = ?,
				updated_at = ?
			WHERE id IN (
				SELECT id FROM webhook_outbox
				WHERE status = ?
					AND next_attempt_at <= ?
					AND (lease_until IS NULL OR lease_until <= ?)
				ORDER BY next_attempt_at ASC, created_at ASC
				LIMIT ?
			)
			AND status = ?
			AND (lease_until IS NULL OR lease_until <= ?)
			RETURNING id, event_type, api_id, resource_id, payload_json,
				status, attempts, next_attempt_at, lease_owner, lease_until,
				created_at, updated_at`,
			scanWebhookOutbox,
			owner, s.timeArg(leaseUntil), s.timeArg(now),
			store.OutboxPending, s.timeArg(now), s.timeArg(now), limit,
			store.OutboxPending, s.timeArg(now))
	}
	if err != nil {
		return nil, err
	}
	sort.Slice(rows, func(i, j int) bool {
		if !rows[i].NextAttemptAt.Equal(rows[j].NextAttemptAt) {
			return rows[i].NextAttemptAt.Before(rows[j].NextAttemptAt)
		}
		if !rows[i].CreatedAt.Equal(rows[j].CreatedAt) {
			return rows[i].CreatedAt.Before(rows[j].CreatedAt)
		}
		return rows[i].ID < rows[j].ID
	})
	return rows, nil
}

// CompleteWebhookOutbox marks a leased outbox row as delivered and releases
// its lease, guarded by lease_owner.
func (s *Store) CompleteWebhookOutbox(ctx context.Context, id, owner string, now time.Time) error {
	_, err := s.db.ExecContext(ctx, s.q(`
		UPDATE webhook_outbox
		SET status = ?, lease_owner = '', lease_until = NULL, updated_at = ?
		WHERE id = ? AND lease_owner = ?`),
		store.OutboxDelivered, s.timeArg(now), id, owner)
	return err
}

// RescheduleWebhookOutbox releases a leased outbox row and either reschedules
// it as pending with backoff or marks it failed once retries are exhausted.
func (s *Store) RescheduleWebhookOutbox(ctx context.Context, id, owner string, attempts int, nextAttemptAt time.Time, failed bool, now time.Time) error {
	status := store.OutboxPending
	if failed {
		status = store.OutboxFailed
	}
	_, err := s.db.ExecContext(ctx, s.q(`
		UPDATE webhook_outbox
		SET status = ?, attempts = ?, next_attempt_at = ?, lease_owner = '', lease_until = NULL, updated_at = ?
		WHERE id = ? AND lease_owner = ?`),
		status, attempts, s.timeArg(nextAttemptAt), s.timeArg(now), id, owner)
	return err
}
