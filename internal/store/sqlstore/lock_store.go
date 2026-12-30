package sqlstore

import (
	"context"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func (s *Store) AcquireEditLock(ctx context.Context, apiID, holderID, holderName string, ttl time.Duration) (*store.EditLockRecord, error) {
	if ttl <= 0 {
		ttl = store.DefaultEditLockTTL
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
