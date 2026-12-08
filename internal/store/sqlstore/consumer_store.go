package sqlstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/bastionsql/bastionsql/internal/store"
)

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
