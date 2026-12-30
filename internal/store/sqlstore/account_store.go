package sqlstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func (s *Store) UpsertAccount(ctx context.Context, acc store.AccountRecord) error {
	rolesJSON, err := marshalSlice(acc.Roles)
	if err != nil {
		return err
	}
	extID := strings.TrimSpace(acc.ExternalID)
	managedBy := strings.TrimSpace(acc.ManagedBy)
	managedInsert := defStr(managedBy, "local")
	now := s.timeArg(time.Now().UTC())
	return s.execBump(ctx, "account.upserted", "", "", "", `
		INSERT INTO accounts (id, name, kind, roles_json, team, department, region, status, password_hash, external_id, managed_by, created_at, updated_at)
		VALUES (?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, roles_json=excluded.roles_json, team=excluded.team,
			department=excluded.department, region=excluded.region, status=excluded.status,
			password_hash=COALESCE(excluded.password_hash, accounts.password_hash),
			external_id=CASE WHEN excluded.external_id <> '' THEN excluded.external_id ELSE accounts.external_id END,
			managed_by=CASE WHEN ? <> '' THEN ? ELSE accounts.managed_by END,
			updated_at=excluded.updated_at
	`, acc.ID, acc.Name, defStr(acc.Kind, store.KindHuman), rolesJSON, nullStr(acc.Team), nullStr(acc.Department), nullStr(acc.Region), defStr(acc.Status, store.StatusActive), nullStr(acc.PasswordHash), extID, managedInsert, now, now, managedBy, managedBy)
}
func scanAccount(withPW bool) func(rowScanner) (store.AccountRecord, error) {
	return func(r rowScanner) (store.AccountRecord, error) {
		var a store.AccountRecord
		var rolesStr string
		var team, dept, reg, pw sql.NullString
		var revBefore, cAt, uAt flexTime
		var err error
		if withPW {
			err = r.Scan(&a.ID, &a.Name, &a.Kind, &rolesStr, &team, &dept, &reg, &a.Status, &pw, &revBefore, &a.ExternalID, &a.ManagedBy, &cAt, &uAt)
		} else {
			err = r.Scan(&a.ID, &a.Name, &a.Kind, &rolesStr, &team, &dept, &reg, &a.Status, &revBefore, &a.ExternalID, &a.ManagedBy, &cAt, &uAt)
		}
		_ = json.Unmarshal([]byte(rolesStr), &a.Roles)
		a.Team, a.Department, a.Region, a.PasswordHash, a.TokensRevokedBefore, a.CreatedAt, a.UpdatedAt = team.String, dept.String, reg.String, pw.String, revBefore.Ptr(), cAt.T, uAt.T
		return a, err
	}
}
func (s *Store) GetAccount(ctx context.Context, id string) (*store.AccountRecord, error) {
	return queryOne(ctx, s.ro(), s.q(`SELECT id, name, kind, `+s.textCast("roles_json")+`, team, department, region, status, password_hash, tokens_revoked_before, external_id, managed_by, created_at, updated_at FROM accounts WHERE id = ?`), scanAccount(true), id)
}
func (s *Store) GetAccountByNameFold(ctx context.Context, name string) (*store.AccountRecord, error) {
	return queryOne(ctx, s.ro(), s.q(`SELECT id, name, kind, `+s.textCast("roles_json")+`, team, department, region, status, password_hash, tokens_revoked_before, external_id, managed_by, created_at, updated_at FROM accounts WHERE LOWER(id) = LOWER(?) OR LOWER(name) = LOWER(?) ORDER BY CASE WHEN LOWER(id) = LOWER(?) THEN 0 ELSE 1 END LIMIT 1`), scanAccount(true), name, name, name)
}
func (s *Store) ListAccountsByIDs(ctx context.Context, ids []string) (map[string]store.AccountRecord, error) {
	out := make(map[string]store.AccountRecord, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	ph := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		ph[i] = "?"
		args[i] = id
	}
	q := `SELECT id, name, kind, ` + s.textCast("roles_json") + `, team, department, region, status, tokens_revoked_before, external_id, managed_by, created_at, updated_at FROM accounts WHERE id IN (` + strings.Join(ph, ",") + `)`
	rows, err := queryAll(ctx, s.ro(), s.qDynamic(q), scanAccount(false), args...)
	if err != nil {
		return nil, err
	}
	for _, a := range rows {
		out[a.ID] = a
	}
	return out, nil
}
func (s *Store) ListAccounts(ctx context.Context) ([]store.AccountRecord, error) {
	return queryAll(ctx, s.ro(), `SELECT id, name, kind, `+s.textCast("roles_json")+`, team, department, region, status, tokens_revoked_before, external_id, managed_by, created_at, updated_at FROM accounts ORDER BY id ASC`, scanAccount(false))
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
	var revBefore, tokRev, tokExp, cAt, uAt flexTime
	err := s.ro().QueryRowContext(ctx, s.q(`
		SELECT a.id, a.name, a.kind, `+s.textCast("a.roles_json")+`, a.team, a.department, a.region, a.status, a.tokens_revoked_before, a.external_id, a.managed_by, a.created_at, a.updated_at, t.revoked_at, t.expires_at
		FROM author_tokens t INNER JOIN accounts a ON a.id = t.account_id WHERE t.token_hash = ?
	`), tokenHash).Scan(&acc.ID, &acc.Name, &acc.Kind, &rolesStr, &team, &dept, &region, &acc.Status, &revBefore, &acc.ExternalID, &acc.ManagedBy, &cAt, &uAt, &tokRev, &tokExp)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil || tokRev.Valid || tokRev.Invalid || !acc.IsActive() || tokExp.Invalid || (tokExp.Valid && !tokExp.T.After(time.Now().UTC())) {
		return nil, err
	}
	_ = json.Unmarshal([]byte(rolesStr), &acc.Roles)
	acc.Team, acc.Department, acc.Region, acc.TokensRevokedBefore, acc.CreatedAt, acc.UpdatedAt = team.String, dept.String, region.String, revBefore.Ptr(), cAt.T, uAt.T
	return &acc, nil
}

func (s *Store) CreateSession(ctx context.Context, sess store.SessionRecord) error {
	_, err := s.db.ExecContext(ctx, s.q(`INSERT INTO sessions (id, account_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`),
		sess.ID, sess.AccountID, sess.CSRFToken, s.timeArg(sess.ExpiresAt), s.timeArg(time.Now().UTC()))
	return err
}
func (s *Store) GetSession(ctx context.Context, id string) (*store.SessionRecord, error) {
	var expValid bool
	sess, err := queryOne(ctx, s.ro(), s.q(`SELECT id, account_id, csrf_token, expires_at, created_at FROM sessions WHERE id = ?`),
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
