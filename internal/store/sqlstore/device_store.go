package sqlstore

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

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
	// Fast read avoids opening a write transaction on every pending poll.
	cur, err := s.scanDeviceCodeRow(s.ro().QueryRowContext(ctx,
		s.q(`SELECT device_code, user_code, status, expires_at, account_id, token_enc FROM device_codes WHERE device_code = ? AND expires_at > ?`),
		deviceCode, s.timeArg(now)))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if cur.Status == "pending" {
		return cur, nil
	}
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
