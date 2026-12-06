package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/jackc/pgx/v5"
)

func (s *Store) ListActiveReleases(ctx context.Context) ([]store.ReleaseRecord, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT DISTINCT ON (api_id, environment)
			api_id, release_no, environment, candidate_id, definition_json::text, definition_hash, created_by, created_at
		FROM releases
		ORDER BY api_id ASC, environment ASC, release_no DESC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []store.ReleaseRecord
	for rows.Next() {
		var rel store.ReleaseRecord
		var candID *string
		var defText string
		if err := rows.Scan(&rel.APIID, &rel.ReleaseNo, &rel.Environment, &candID, &defText, &rel.DefinitionHash, &rel.CreatedBy, &rel.CreatedAt); err != nil {
			return nil, err
		}
		if candID != nil {
			rel.CandidateID = *candID
		}
		rel.DefinitionJSON = json.RawMessage(defText)
		out = append(out, rel)
	}
	return out, rows.Err()
}

func (s *Store) UpsertConsumer(ctx context.Context, c store.ConsumerRecord) error {
	if c.Kind == "" {
		c.Kind = "agent"
	}
	if c.Status == "" {
		c.Status = "active"
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO consumers (id, name, kind, team, status, revoked_at)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (id) DO UPDATE SET
			name = EXCLUDED.name,
			kind = EXCLUDED.kind,
			team = EXCLUDED.team,
			status = EXCLUDED.status,
			revoked_at = EXCLUDED.revoked_at,
			updated_at = NOW()
	`, c.ID, c.Name, c.Kind, nullIfEmpty(c.Team), c.Status, c.RevokedAt)
	return err
}

func (s *Store) GetConsumer(ctx context.Context, id string) (*store.ConsumerRecord, error) {
	var c store.ConsumerRecord
	var team *string
	err := s.pool.QueryRow(ctx, `
		SELECT id, name, kind, team, status, revoked_at, created_at, updated_at
		FROM consumers WHERE id = $1
	`, id).Scan(&c.ID, &c.Name, &c.Kind, &team, &c.Status, &c.RevokedAt, &c.CreatedAt, &c.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if team != nil {
		c.Team = *team
	}
	return &c, nil
}

func (s *Store) CreateConsumerCredential(ctx context.Context, cred store.ConsumerCredentialRecord) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO consumer_credentials (id, consumer_id, name, prefix, secret_hash, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6)
	`, cred.ID, cred.ConsumerID, cred.Name, cred.Prefix, cred.SecretHash, cred.ExpiresAt)
	return err
}

func (s *Store) AuthenticateConsumerBySecretHash(ctx context.Context, secretHash string) (*store.ConsumerRecord, error) {
	var c store.ConsumerRecord
	var team *string
	var credRev, credExp *time.Time
	err := s.pool.QueryRow(ctx, `
		SELECT c.id, c.name, c.kind, c.team, c.status, c.revoked_at, c.created_at, c.updated_at,
		       cc.revoked_at, cc.expires_at
		FROM consumer_credentials cc
		INNER JOIN consumers c ON c.id = cc.consumer_id
		WHERE cc.secret_hash = $1
	`, secretHash).Scan(&c.ID, &c.Name, &c.Kind, &team, &c.Status, &c.RevokedAt, &c.CreatedAt, &c.UpdatedAt, &credRev, &credExp)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if c.RevokedAt != nil || credRev != nil || c.Status != "active" {
		return nil, nil
	}
	if credExp != nil && credExp.Before(time.Now().UTC()) {
		return nil, nil
	}
	if team != nil {
		c.Team = *team
	}
	return &c, nil
}

func (s *Store) UpsertAccount(ctx context.Context, acc store.AccountRecord) error {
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
	_, err = s.pool.Exec(ctx, `
		INSERT INTO accounts (id, name, kind, roles_json, team, department, region, status, password_hash)
		VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9)
		ON CONFLICT (id) DO UPDATE SET
			name = EXCLUDED.name,
			kind = EXCLUDED.kind,
			roles_json = EXCLUDED.roles_json,
			team = EXCLUDED.team,
			department = EXCLUDED.department,
			region = EXCLUDED.region,
			status = EXCLUDED.status,
			password_hash = COALESCE(EXCLUDED.password_hash, accounts.password_hash),
			updated_at = NOW()
	`, acc.ID, acc.Name, acc.Kind, string(rolesBytes), nullIfEmpty(acc.Team), nullIfEmpty(acc.Department), nullIfEmpty(acc.Region), acc.Status, nullIfEmpty(acc.PasswordHash))
	return err
}

func (s *Store) GetAccount(ctx context.Context, id string) (*store.AccountRecord, error) {
	var acc store.AccountRecord
	var rolesText string
	var team, dept, region, pwHash *string
	err := s.pool.QueryRow(ctx, `
		SELECT id, name, kind, roles_json::text, team, department, region, status, password_hash, created_at, updated_at
		FROM accounts WHERE id = $1
	`, id).Scan(&acc.ID, &acc.Name, &acc.Kind, &rolesText, &team, &dept, &region, &acc.Status, &pwHash, &acc.CreatedAt, &acc.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(rolesText), &acc.Roles)
	if team != nil {
		acc.Team = *team
	}
	if dept != nil {
		acc.Department = *dept
	}
	if region != nil {
		acc.Region = *region
	}
	if pwHash != nil {
		acc.PasswordHash = *pwHash
	}
	return &acc, nil
}

func (s *Store) CreateAuthorToken(ctx context.Context, tok store.AuthorTokenRecord) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO author_tokens (id, account_id, name, prefix, token_hash, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6)
	`, tok.ID, tok.AccountID, tok.Name, tok.Prefix, tok.TokenHash, tok.ExpiresAt)
	return err
}

func (s *Store) AuthenticateAuthorByTokenHash(ctx context.Context, tokenHash string) (*store.AccountRecord, error) {
	var acc store.AccountRecord
	var rolesText string
	var team, dept, region *string
	var tokRev, tokExp *time.Time
	err := s.pool.QueryRow(ctx, `
		SELECT a.id, a.name, a.kind, a.roles_json::text, a.team, a.department, a.region, a.status, a.created_at, a.updated_at,
		       t.revoked_at, t.expires_at
		FROM author_tokens t
		INNER JOIN accounts a ON a.id = t.account_id
		WHERE t.token_hash = $1
	`, tokenHash).Scan(&acc.ID, &acc.Name, &acc.Kind, &rolesText, &team, &dept, &region, &acc.Status, &acc.CreatedAt, &acc.UpdatedAt, &tokRev, &tokExp)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if tokRev != nil || acc.Status != "active" {
		return nil, nil
	}
	if tokExp != nil && tokExp.Before(time.Now().UTC()) {
		return nil, nil
	}
	_ = json.Unmarshal([]byte(rolesText), &acc.Roles)
	if team != nil {
		acc.Team = *team
	}
	if dept != nil {
		acc.Department = *dept
	}
	if region != nil {
		acc.Region = *region
	}
	return &acc, nil
}

func (s *Store) UpsertBinding(ctx context.Context, b store.AccessBindingRecord) error {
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
	_, err = s.pool.Exec(ctx, `
		INSERT INTO access_bindings (id, consumer_id, api_id, environment, allowed_fields_json, rate_limit_per_min, approved_by, revoked_at, expires_at)
		VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
		ON CONFLICT (consumer_id, api_id, environment) DO UPDATE SET
			allowed_fields_json = EXCLUDED.allowed_fields_json,
			rate_limit_per_min = EXCLUDED.rate_limit_per_min,
			approved_by = EXCLUDED.approved_by,
			revoked_at = EXCLUDED.revoked_at,
			expires_at = EXCLUDED.expires_at
	`, b.ID, b.ConsumerID, b.APIID, b.Environment, string(fieldsBytes), b.RateLimitPerMin, b.ApprovedBy, b.RevokedAt, b.ExpiresAt)
	return err
}

func (s *Store) GetBinding(ctx context.Context, consumerID, apiID, env string) (*store.AccessBindingRecord, error) {
	if env == "" {
		env = "prod"
	}
	var b store.AccessBindingRecord
	var fieldsText string
	err := s.pool.QueryRow(ctx, `
		SELECT id, consumer_id, api_id, environment, allowed_fields_json::text, rate_limit_per_min, approved_by, revoked_at, expires_at, created_at
		FROM access_bindings
		WHERE consumer_id = $1 AND api_id = $2 AND environment = $3
	`, consumerID, apiID, env).Scan(&b.ID, &b.ConsumerID, &b.APIID, &b.Environment, &fieldsText, &b.RateLimitPerMin, &b.ApprovedBy, &b.RevokedAt, &b.ExpiresAt, &b.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(fieldsText), &b.AllowedFields)
	return &b, nil
}

func (s *Store) ListBindings(ctx context.Context, filter store.BindingFilter) ([]store.AccessBindingRecord, error) {
	var clauses []string
	var args []any
	idx := 1
	if filter.ConsumerID != "" {
		clauses = append(clauses, fmt.Sprintf("consumer_id = $%d", idx))
		args = append(args, filter.ConsumerID)
		idx++
	}
	if filter.APIID != "" {
		clauses = append(clauses, fmt.Sprintf("api_id = $%d", idx))
		args = append(args, filter.APIID)
		idx++
	}
	if filter.Environment != "" {
		clauses = append(clauses, fmt.Sprintf("environment = $%d", idx))
		args = append(args, filter.Environment)
		idx++
	}
	q := `SELECT id, consumer_id, api_id, environment, allowed_fields_json::text, rate_limit_per_min, approved_by, revoked_at, expires_at, created_at FROM access_bindings`
	if len(clauses) > 0 {
		q += " WHERE " + strings.Join(clauses, " AND ")
	}
	q += " ORDER BY created_at ASC"

	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []store.AccessBindingRecord
	for rows.Next() {
		var b store.AccessBindingRecord
		var fieldsText string
		if err := rows.Scan(&b.ID, &b.ConsumerID, &b.APIID, &b.Environment, &fieldsText, &b.RateLimitPerMin, &b.ApprovedBy, &b.RevokedAt, &b.ExpiresAt, &b.CreatedAt); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(fieldsText), &b.AllowedFields)
		out = append(out, b)
	}
	return out, rows.Err()
}

func (s *Store) CreateWriteTicket(ctx context.Context, ticket store.WriteTicketRecord) error {
	if ticket.Environment == "" {
		ticket.Environment = "prod"
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO write_tickets (id, api_id, environment, max_estimated_rows, requested_by, approved_by, reason, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
	`, ticket.ID, ticket.APIID, ticket.Environment, ticket.MaxEstimatedRows, ticket.RequestedBy, ticket.ApprovedBy, ticket.Reason, ticket.ExpiresAt)
	return err
}

func (s *Store) GetWriteTicket(ctx context.Context, id string) (*store.WriteTicketRecord, error) {
	var t store.WriteTicketRecord
	err := s.pool.QueryRow(ctx, `
		SELECT id, api_id, environment, max_estimated_rows, requested_by, approved_by, reason, expires_at, consumed_at, created_at
		FROM write_tickets WHERE id = $1
	`, id).Scan(&t.ID, &t.APIID, &t.Environment, &t.MaxEstimatedRows, &t.RequestedBy, &t.ApprovedBy, &t.Reason, &t.ExpiresAt, &t.ConsumedAt, &t.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &t, nil
}

func (s *Store) ConsumeWriteTicket(ctx context.Context, id string) error {
	_, err := s.pool.Exec(ctx, `UPDATE write_tickets SET consumed_at = NOW() WHERE id = $1 AND consumed_at IS NULL`, id)
	return err
}

func (s *Store) RecordInvocation(ctx context.Context, inv store.InvocationRecord) error {
	if inv.Environment == "" {
		inv.Environment = "prod"
	}
	fieldsBytes, err := json.Marshal(inv.ReturnedFields)
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `
		INSERT INTO invocations (id, consumer_id, binding_id, api_id, release_no, environment, channel, outcome, error_code, duration_ms, row_count, returned_fields_json, param_hash, trace_id)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14)
	`, inv.ID, nullIfEmpty(inv.ConsumerID), nullIfEmpty(inv.BindingID), inv.APIID, inv.ReleaseNo, inv.Environment, inv.Channel, inv.Outcome, nullIfEmpty(inv.ErrorCode), inv.DurationMs, inv.RowCount, string(fieldsBytes), inv.ParamHash, inv.TraceID)
	return err
}

func (s *Store) ListInvocations(ctx context.Context, apiID string, limit int) ([]store.InvocationRecord, error) {
	q := `SELECT id, consumer_id, binding_id, api_id, release_no, environment, channel, outcome, error_code, duration_ms, row_count, returned_fields_json::text, param_hash, trace_id, created_at FROM invocations`
	var args []any
	idx := 1
	if apiID != "" {
		q += fmt.Sprintf(` WHERE api_id = $%d`, idx)
		args = append(args, apiID)
		idx++
	}
	q += ` ORDER BY created_at DESC`
	if limit > 0 {
		q += fmt.Sprintf(` LIMIT $%d`, idx)
		args = append(args, limit)
	}
	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []store.InvocationRecord
	for rows.Next() {
		var inv store.InvocationRecord
		var consID, bindID, errCode *string
		var fieldsText string
		if err := rows.Scan(&inv.ID, &consID, &bindID, &inv.APIID, &inv.ReleaseNo, &inv.Environment, &inv.Channel, &inv.Outcome, &errCode, &inv.DurationMs, &inv.RowCount, &fieldsText, &inv.ParamHash, &inv.TraceID, &inv.CreatedAt); err != nil {
			return nil, err
		}
		if consID != nil {
			inv.ConsumerID = *consID
		}
		if bindID != nil {
			inv.BindingID = *bindID
		}
		if errCode != nil {
			inv.ErrorCode = *errCode
		}
		_ = json.Unmarshal([]byte(fieldsText), &inv.ReturnedFields)
		out = append(out, inv)
	}
	return out, rows.Err()
}
