package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/store"
)

func (s *Store) DB() *sql.DB { return s.db }

func (s *Store) ListActiveReleases(ctx context.Context) ([]store.ReleaseRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT r.api_id, r.release_no, r.environment, r.candidate_id, r.definition_json, r.definition_hash, r.created_by, r.created_at
		FROM releases r
		INNER JOIN (
			SELECT api_id, environment, MAX(release_no) AS max_rel
			FROM releases
			GROUP BY api_id, environment
		) latest ON r.api_id = latest.api_id AND r.environment = latest.environment AND r.release_no = latest.max_rel
		ORDER BY r.api_id ASC, r.environment ASC
	`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []store.ReleaseRecord
	for rows.Next() {
		var rel store.ReleaseRecord
		var candID sql.NullString
		var defStr, createdStr string
		if err := rows.Scan(&rel.APIID, &rel.ReleaseNo, &rel.Environment, &candID, &defStr, &rel.DefinitionHash, &rel.CreatedBy, &createdStr); err != nil {
			return nil, err
		}
		rel.CandidateID = candID.String
		rel.DefinitionJSON = json.RawMessage(defStr)
		rel.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
		out = append(out, rel)
	}
	return out, rows.Err()
}

func (s *Store) UpsertConsumer(ctx context.Context, c store.ConsumerRecord) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if c.Kind == "" {
		c.Kind = "agent"
	}
	if c.Status == "" {
		c.Status = "active"
	}
	var revStr any
	if c.RevokedAt != nil {
		revStr = c.RevokedAt.UTC().Format(time.RFC3339Nano)
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO consumers (id, name, kind, team, status, revoked_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = excluded.name,
			kind = excluded.kind,
			team = excluded.team,
			status = excluded.status,
			revoked_at = excluded.revoked_at,
			updated_at = excluded.updated_at
	`, c.ID, c.Name, c.Kind, c.Team, c.Status, revStr, now, now)
	return err
}

func (s *Store) GetConsumer(ctx context.Context, id string) (*store.ConsumerRecord, error) {
	var c store.ConsumerRecord
	var team, revStr sql.NullString
	var createdStr, updatedStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT id, name, kind, team, status, revoked_at, created_at, updated_at
		FROM consumers WHERE id = ?
	`, id).Scan(&c.ID, &c.Name, &c.Kind, &team, &c.Status, &revStr, &createdStr, &updatedStr)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	c.Team = team.String
	c.RevokedAt = parseNullTime(revStr)
	c.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	c.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedStr)
	return &c, nil
}

func (s *Store) CreateConsumerCredential(ctx context.Context, cred store.ConsumerCredentialRecord) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	var expStr any
	if cred.ExpiresAt != nil {
		expStr = cred.ExpiresAt.UTC().Format(time.RFC3339Nano)
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO consumer_credentials (id, consumer_id, name, prefix, secret_hash, revoked_at, expires_at, created_at)
		VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
	`, cred.ID, cred.ConsumerID, cred.Name, cred.Prefix, cred.SecretHash, expStr, now)
	return err
}

func (s *Store) AuthenticateConsumerBySecretHash(ctx context.Context, secretHash string) (*store.ConsumerRecord, error) {
	var c store.ConsumerRecord
	var team, cRev, credRev, credExp sql.NullString
	var createdStr, updatedStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT c.id, c.name, c.kind, c.team, c.status, c.revoked_at, c.created_at, c.updated_at,
		       cc.revoked_at, cc.expires_at
		FROM consumer_credentials cc
		INNER JOIN consumers c ON c.id = cc.consumer_id
		WHERE cc.secret_hash = ?
	`, secretHash).Scan(&c.ID, &c.Name, &c.Kind, &team, &c.Status, &cRev, &createdStr, &updatedStr, &credRev, &credExp)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if cRev.Valid || credRev.Valid || c.Status != "active" {
		return nil, nil
	}
	if exp := parseNullTime(credExp); exp != nil && exp.Before(time.Now().UTC()) {
		return nil, nil
	}
	c.Team = team.String
	c.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	c.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedStr)
	return &c, nil
}

func (s *Store) UpsertAccount(ctx context.Context, acc store.AccountRecord) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if acc.Kind == "" {
		acc.Kind = "human"
	}
	if acc.Status == "" {
		acc.Status = "active"
	}
	rolesBytes, err := json.Marshal(acc.Roles)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO accounts (id, name, kind, roles_json, team, department, region, status, password_hash, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = excluded.name,
			kind = excluded.kind,
			roles_json = excluded.roles_json,
			team = excluded.team,
			department = excluded.department,
			region = excluded.region,
			status = excluded.status,
			password_hash = COALESCE(excluded.password_hash, accounts.password_hash),
			updated_at = excluded.updated_at
	`, acc.ID, acc.Name, acc.Kind, string(rolesBytes), acc.Team, acc.Department, acc.Region, acc.Status, nullStr(acc.PasswordHash), now, now)
	return err
}

func (s *Store) GetAccount(ctx context.Context, id string) (*store.AccountRecord, error) {
	var acc store.AccountRecord
	var rolesStr, createdStr, updatedStr string
	var team, dept, region, pwHash sql.NullString
	err := s.db.QueryRowContext(ctx, `
		SELECT id, name, kind, roles_json, team, department, region, status, password_hash, created_at, updated_at
		FROM accounts WHERE id = ?
	`, id).Scan(&acc.ID, &acc.Name, &acc.Kind, &rolesStr, &team, &dept, &region, &acc.Status, &pwHash, &createdStr, &updatedStr)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(rolesStr), &acc.Roles)
	acc.Team = team.String
	acc.Department = dept.String
	acc.Region = region.String
	acc.PasswordHash = pwHash.String
	acc.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	acc.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedStr)
	return &acc, nil
}

func (s *Store) CreateAuthorToken(ctx context.Context, tok store.AuthorTokenRecord) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	var expStr any
	if tok.ExpiresAt != nil {
		expStr = tok.ExpiresAt.UTC().Format(time.RFC3339Nano)
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO author_tokens (id, account_id, name, prefix, token_hash, revoked_at, expires_at, created_at)
		VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
	`, tok.ID, tok.AccountID, tok.Name, tok.Prefix, tok.TokenHash, expStr, now)
	return err
}

func (s *Store) AuthenticateAuthorByTokenHash(ctx context.Context, tokenHash string) (*store.AccountRecord, error) {
	var acc store.AccountRecord
	var rolesStr, createdStr, updatedStr string
	var team, dept, region, tokRev, tokExp sql.NullString
	err := s.db.QueryRowContext(ctx, `
		SELECT a.id, a.name, a.kind, a.roles_json, a.team, a.department, a.region, a.status, a.created_at, a.updated_at,
		       t.revoked_at, t.expires_at
		FROM author_tokens t
		INNER JOIN accounts a ON a.id = t.account_id
		WHERE t.token_hash = ?
	`, tokenHash).Scan(&acc.ID, &acc.Name, &acc.Kind, &rolesStr, &team, &dept, &region, &acc.Status, &createdStr, &updatedStr, &tokRev, &tokExp)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if tokRev.Valid || acc.Status != "active" {
		return nil, nil
	}
	if exp := parseNullTime(tokExp); exp != nil && exp.Before(time.Now().UTC()) {
		return nil, nil
	}
	_ = json.Unmarshal([]byte(rolesStr), &acc.Roles)
	acc.Team = team.String
	acc.Department = dept.String
	acc.Region = region.String
	acc.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	acc.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedStr)
	return &acc, nil
}

func (s *Store) UpsertBinding(ctx context.Context, b store.AccessBindingRecord) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if b.Environment == "" {
		b.Environment = "prod"
	}
	if b.RateLimitPerMin <= 0 {
		b.RateLimitPerMin = 120
	}
	fieldsBytes, err := json.Marshal(b.AllowedFields)
	if err != nil {
		return err
	}
	var revStr, expStr any
	if b.RevokedAt != nil {
		revStr = b.RevokedAt.UTC().Format(time.RFC3339Nano)
	}
	if b.ExpiresAt != nil {
		expStr = b.ExpiresAt.UTC().Format(time.RFC3339Nano)
	}
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO access_bindings (id, consumer_id, api_id, environment, allowed_fields_json, rate_limit_per_min, approved_by, revoked_at, expires_at, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(consumer_id, api_id, environment) DO UPDATE SET
			allowed_fields_json = excluded.allowed_fields_json,
			rate_limit_per_min = excluded.rate_limit_per_min,
			approved_by = excluded.approved_by,
			revoked_at = excluded.revoked_at,
			expires_at = excluded.expires_at
	`, b.ID, b.ConsumerID, b.APIID, b.Environment, string(fieldsBytes), b.RateLimitPerMin, b.ApprovedBy, revStr, expStr, now)
	return err
}

func (s *Store) GetBinding(ctx context.Context, consumerID, apiID, env string) (*store.AccessBindingRecord, error) {
	if env == "" {
		env = "prod"
	}
	var b store.AccessBindingRecord
	var fieldsStr, createdStr string
	var revStr, expStr sql.NullString
	err := s.db.QueryRowContext(ctx, `
		SELECT id, consumer_id, api_id, environment, allowed_fields_json, rate_limit_per_min, approved_by, revoked_at, expires_at, created_at
		FROM access_bindings
		WHERE consumer_id = ? AND api_id = ? AND environment = ?
	`, consumerID, apiID, env).Scan(&b.ID, &b.ConsumerID, &b.APIID, &b.Environment, &fieldsStr, &b.RateLimitPerMin, &b.ApprovedBy, &revStr, &expStr, &createdStr)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(fieldsStr), &b.AllowedFields)
	b.RevokedAt = parseNullTime(revStr)
	b.ExpiresAt = parseNullTime(expStr)
	b.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	return &b, nil
}

func (s *Store) ListBindings(ctx context.Context, filter store.BindingFilter) ([]store.AccessBindingRecord, error) {
	var clauses []string
	var args []any
	if filter.ConsumerID != "" {
		clauses = append(clauses, "consumer_id = ?")
		args = append(args, filter.ConsumerID)
	}
	if filter.APIID != "" {
		clauses = append(clauses, "api_id = ?")
		args = append(args, filter.APIID)
	}
	if filter.Environment != "" {
		clauses = append(clauses, "environment = ?")
		args = append(args, filter.Environment)
	}
	q := `SELECT id, consumer_id, api_id, environment, allowed_fields_json, rate_limit_per_min, approved_by, revoked_at, expires_at, created_at FROM access_bindings`
	if len(clauses) > 0 {
		q += " WHERE " + strings.Join(clauses, " AND ")
	}
	q += " ORDER BY created_at ASC"

	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []store.AccessBindingRecord
	for rows.Next() {
		var b store.AccessBindingRecord
		var fieldsStr, createdStr string
		var revStr, expStr sql.NullString
		if err := rows.Scan(&b.ID, &b.ConsumerID, &b.APIID, &b.Environment, &fieldsStr, &b.RateLimitPerMin, &b.ApprovedBy, &revStr, &expStr, &createdStr); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(fieldsStr), &b.AllowedFields)
		b.RevokedAt = parseNullTime(revStr)
		b.ExpiresAt = parseNullTime(expStr)
		b.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
		out = append(out, b)
	}
	return out, rows.Err()
}

func (s *Store) CreateWriteTicket(ctx context.Context, ticket store.WriteTicketRecord) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if ticket.Environment == "" {
		ticket.Environment = "prod"
	}
	var expStr any
	if ticket.ExpiresAt != nil {
		expStr = ticket.ExpiresAt.UTC().Format(time.RFC3339Nano)
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO write_tickets (id, api_id, environment, max_estimated_rows, requested_by, approved_by, reason, expires_at, consumed_at, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
	`, ticket.ID, ticket.APIID, ticket.Environment, ticket.MaxEstimatedRows, ticket.RequestedBy, ticket.ApprovedBy, ticket.Reason, expStr, now)
	return err
}

func (s *Store) GetWriteTicket(ctx context.Context, id string) (*store.WriteTicketRecord, error) {
	var t store.WriteTicketRecord
	var expStr, consStr sql.NullString
	var createdStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT id, api_id, environment, max_estimated_rows, requested_by, approved_by, reason, expires_at, consumed_at, created_at
		FROM write_tickets WHERE id = ?
	`, id).Scan(&t.ID, &t.APIID, &t.Environment, &t.MaxEstimatedRows, &t.RequestedBy, &t.ApprovedBy, &t.Reason, &expStr, &consStr, &createdStr)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	t.ExpiresAt = parseNullTime(expStr)
	t.ConsumedAt = parseNullTime(consStr)
	t.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	return &t, nil
}

func (s *Store) ConsumeWriteTicket(ctx context.Context, id string) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := s.db.ExecContext(ctx, `UPDATE write_tickets SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL`, now, id)
	return err
}

func (s *Store) RecordInvocation(ctx context.Context, inv store.InvocationRecord) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if inv.Environment == "" {
		inv.Environment = "prod"
	}
	fieldsBytes, err := json.Marshal(inv.ReturnedFields)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO invocations (id, consumer_id, binding_id, api_id, release_no, environment, channel, outcome, error_code, duration_ms, row_count, returned_fields_json, param_hash, trace_id, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, inv.ID, nullStr(inv.ConsumerID), nullStr(inv.BindingID), inv.APIID, inv.ReleaseNo, inv.Environment, inv.Channel, inv.Outcome, nullStr(inv.ErrorCode), inv.DurationMs, inv.RowCount, string(fieldsBytes), inv.ParamHash, inv.TraceID, now)
	return err
}

func (s *Store) ListInvocations(ctx context.Context, apiID string, limit int) ([]store.InvocationRecord, error) {
	q := `SELECT id, consumer_id, binding_id, api_id, release_no, environment, channel, outcome, error_code, duration_ms, row_count, returned_fields_json, param_hash, trace_id, created_at FROM invocations`
	var args []any
	if apiID != "" {
		q += ` WHERE api_id = ?`
		args = append(args, apiID)
	}
	q += ` ORDER BY created_at DESC`
	if limit > 0 {
		q += ` LIMIT ?`
		args = append(args, limit)
	}
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []store.InvocationRecord
	for rows.Next() {
		var inv store.InvocationRecord
		var consID, bindID, errCode sql.NullString
		var fieldsStr, createdStr string
		if err := rows.Scan(&inv.ID, &consID, &bindID, &inv.APIID, &inv.ReleaseNo, &inv.Environment, &inv.Channel, &inv.Outcome, &errCode, &inv.DurationMs, &inv.RowCount, &fieldsStr, &inv.ParamHash, &inv.TraceID, &createdStr); err != nil {
			return nil, err
		}
		inv.ConsumerID = consID.String
		inv.BindingID = bindID.String
		inv.ErrorCode = errCode.String
		_ = json.Unmarshal([]byte(fieldsStr), &inv.ReturnedFields)
		inv.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
		out = append(out, inv)
	}
	return out, rows.Err()
}

func parseNullTime(ns sql.NullString) *time.Time {
	if !ns.Valid || ns.String == "" {
		return nil
	}
	ts, err := time.Parse(time.RFC3339Nano, ns.String)
	if err != nil {
		return nil
	}
	return &ts
}

func nullStr(s string) any {
	if s == "" {
		return nil
	}
	return s
}
