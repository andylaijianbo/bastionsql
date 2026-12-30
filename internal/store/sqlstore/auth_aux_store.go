package sqlstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func (s *Store) ListAuthorTokens(ctx context.Context, accountID string) ([]store.AuthorTokenRecord, error) {
	q := `SELECT id, account_id, name, prefix, revoked_at, expires_at, created_at FROM author_tokens`
	var args []any
	if accountID != "" {
		q += ` WHERE account_id = ?`
		args = append(args, accountID)
	}
	return queryAll(ctx, s.ro(), s.q(q+` ORDER BY created_at DESC`), func(r rowScanner) (store.AuthorTokenRecord, error) {
		var tok store.AuthorTokenRecord
		var rev, exp, cAt flexTime
		err := r.Scan(&tok.ID, &tok.AccountID, &tok.Name, &tok.Prefix, &rev, &exp, &cAt)
		tok.RevokedAt, tok.ExpiresAt, tok.CreatedAt = rev.Ptr(), exp.Ptr(), cAt.T
		return tok, err
	}, args...)
}

func (s *Store) RevokeAuthorToken(ctx context.Context, id, actor string) error {
	return s.revokeByID(ctx, "author_tokens", "author_token", store.AuditTokenRevoked, id, actor)
}

func (s *Store) RevokeConsumerCredential(ctx context.Context, id, actor string) error {
	return s.revokeByID(ctx, "consumer_credentials", "consumer_credential", store.AuditCredentialRevoked, id, actor)
}

func (s *Store) RevokeBinding(ctx context.Context, id, actor string) error {
	tx, err := s.beginAuditTx(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	b, err := scanBinding(tx.QueryRowContext(ctx, s.q("SELECT "+s.bindCols()+" FROM access_bindings WHERE id=?"), id))
	if errors.Is(err, sql.ErrNoRows) {
		return store.ErrNotFound
	}
	if err != nil {
		return err
	}
	if b.RevokedAt != nil {
		return nil
	}
	if _, err = tx.ExecContext(ctx, s.q("UPDATE access_bindings SET revoked_at=? WHERE id=?"), s.timeArg(time.Now()), id); err != nil {
		return err
	}
	if err = tx.queueAuditChange(actor, store.AuditBindingRevoked, "binding", id, "Access binding revoked", map[string]any{"apiId": b.APIID, "consumerId": b.ConsumerID, "environment": b.Environment}); err != nil {
		return err
	}
	if err = tx.commit(ctx); err != nil {
		return err
	}
	s.bump(ctx, "binding.revoked", b.APIID, b.ConsumerID, b.Environment)
	return nil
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
	return queryAll(ctx, s.ro(), `SELECT id, name, description, `+s.textCast("permissions_json")+`, created_by, created_at, updated_at FROM custom_roles ORDER BY id ASC`, func(r rowScanner) (store.RoleRecord, error) {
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
