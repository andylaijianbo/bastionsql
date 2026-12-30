package sqlstore

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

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
	return queryOne(ctx, s.ro(), s.q(`SELECT `+s.webhookCols()+` FROM webhooks WHERE id = ?`), scanWebhook(s.keyRing.Decrypt), id)
}

func (s *Store) ListWebhooks(ctx context.Context) ([]store.WebhookRecord, error) {
	return queryAll(ctx, s.ro(), `SELECT `+s.webhookCols()+` FROM webhooks ORDER BY id ASC`, scanWebhook(nil))
}

// ListEnabledWebhooksWithSecrets loads all enabled webhooks with decrypted
// signing secrets in a single query.
func (s *Store) ListEnabledWebhooksWithSecrets(ctx context.Context) ([]store.WebhookRecord, error) {
	return queryAll(ctx, s.ro(), `SELECT `+s.webhookCols()+` FROM webhooks WHERE enabled = TRUE ORDER BY id ASC`, scanWebhook(s.keyRing.Decrypt))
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

func (s *Store) PruneWebhookOutbox(ctx context.Context, before time.Time) (int64, error) {
	res, err := s.db.ExecContext(ctx, s.q(`DELETE FROM webhook_outbox WHERE status IN ('delivered','failed') AND updated_at < ?`), s.timeArg(before))
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func (s *Store) PruneWriteIdempotency(ctx context.Context, before time.Time) (int64, error) {
	res, err := s.db.ExecContext(ctx, s.q(`DELETE FROM write_idempotency WHERE updated_at < ? AND state IN ('COMPLETED','ABORTED')`), s.timeArg(before))
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// PruneExpiredCounterWindows deletes rate limit and loop-breaker buckets whose
// window end timestamp is <= now. Rows written before migration 0021 have NULL
// expires_at and are left to age out only after they receive new counter writes.
func (s *Store) PruneExpiredCounterWindows(ctx context.Context, now time.Time) (int64, error) {
	var total int64
	for _, tbl := range []string{"rate_limit_windows", "loop_breaker_hits"} {
		res, err := s.db.ExecContext(ctx, s.q(`DELETE FROM `+tbl+` WHERE expires_at IS NOT NULL AND expires_at <= ?`), s.timeArg(now.UTC()))
		if err != nil {
			return total, err
		}
		if n, err := res.RowsAffected(); err == nil {
			total += n
		}
	}
	return total, nil
}
