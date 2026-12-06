package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/jackc/pgx/v5"
)

func (s *Store) ReEncryptAllDatasources(ctx context.Context) (int, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	rows, err := tx.Query(ctx, `SELECT id, encrypted_connection FROM datasources FOR UPDATE`)
	if err != nil {
		return 0, err
	}
	type item struct {
		id  string
		enc string
	}
	var items []item
	for rows.Next() {
		var it item
		if err := rows.Scan(&it.id, &it.enc); err != nil {
			rows.Close()
			return 0, err
		}
		items = append(items, it)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	now := time.Now().UTC()
	count := 0
	for _, it := range items {
		reenc, _, err := s.keyRing.ReEncrypt(it.enc)
		if err != nil {
			return 0, err
		}
		if _, err := tx.Exec(ctx, `UPDATE datasources SET encrypted_connection = $1, updated_at = $2 WHERE id = $3`, reenc, now, it.id); err != nil {
			return 0, err
		}
		count++
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return count, nil
}

func (s *Store) ListAPIs(ctx context.Context) ([]store.APIRecord, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, name, COALESCE(owner_team,''), COALESCE(owner_id,''), active_release_no, acceptance_cases_json::text, created_at, updated_at
		FROM apis
		ORDER BY id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []store.APIRecord
	for rows.Next() {
		var a store.APIRecord
		if err := rows.Scan(&a.ID, &a.Name, &a.OwnerTeam, &a.OwnerID, &a.ActiveReleaseNo, &a.AcceptanceCases, &a.CreatedAt, &a.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) ListReleases(ctx context.Context, apiID, env string) ([]store.ReleaseRecord, error) {
	query := `
		SELECT api_id, release_no, environment, COALESCE(candidate_id,''), definition_json, definition_hash, created_by, created_at
		FROM releases WHERE api_id = $1
	`
	args := []any{apiID}
	if strings.TrimSpace(env) != "" {
		query += ` AND environment = $2`
		args = append(args, env)
	}
	query += ` ORDER BY release_no DESC, environment ASC`

	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []store.ReleaseRecord
	for rows.Next() {
		var rel store.ReleaseRecord
		if err := rows.Scan(&rel.APIID, &rel.ReleaseNo, &rel.Environment, &rel.CandidateID, &rel.DefinitionJSON, &rel.DefinitionHash, &rel.CreatedBy, &rel.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, rel)
	}
	return out, rows.Err()
}

func (s *Store) GetReleaseVersion(ctx context.Context, apiID, env string, releaseNo int) (*store.ReleaseRecord, error) {
	var rel store.ReleaseRecord
	err := s.pool.QueryRow(ctx, `
		SELECT api_id, release_no, environment, COALESCE(candidate_id,''), definition_json, definition_hash, created_by, created_at
		FROM releases
		WHERE api_id = $1 AND environment = $2 AND release_no = $3
	`, apiID, env, releaseNo).Scan(&rel.APIID, &rel.ReleaseNo, &rel.Environment, &rel.CandidateID, &rel.DefinitionJSON, &rel.DefinitionHash, &rel.CreatedBy, &rel.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &rel, nil
}

func (s *Store) CreateCandidate(ctx context.Context, cand store.CandidateRecord) error {
	now := time.Now().UTC()
	if cand.ProposedVia == "" {
		cand.ProposedVia = "http"
	}
	risk := cand.RiskJSON
	if len(risk) == 0 {
		risk = json.RawMessage("{}")
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO candidates (
			id, api_id, environment, base_release_no, state, proposed_by, proposed_via,
			definition_json, definition_hash, policy_hash, risk_json, created_at, updated_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb, $12, $13)
	`, cand.ID, cand.APIID, cand.Environment, cand.BaseReleaseNo, cand.State, cand.ProposedBy, cand.ProposedVia,
		cand.DefinitionJSON, cand.DefinitionHash, cand.PolicyHash, risk, now, now)
	return err
}

func (s *Store) GetCandidate(ctx context.Context, id string) (*store.CandidateRecord, error) {
	var c store.CandidateRecord
	err := s.pool.QueryRow(ctx, `
		SELECT id, api_id, environment, base_release_no, state, proposed_by, proposed_via,
		       definition_json, definition_hash, policy_hash, risk_json, created_at, updated_at
		FROM candidates WHERE id = $1
	`, id).Scan(&c.ID, &c.APIID, &c.Environment, &c.BaseReleaseNo, &c.State, &c.ProposedBy, &c.ProposedVia,
		&c.DefinitionJSON, &c.DefinitionHash, &c.PolicyHash, &c.RiskJSON, &c.CreatedAt, &c.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &c, nil
}

func (s *Store) ListCandidates(ctx context.Context, apiID string) ([]store.CandidateRecord, error) {
	query := `
		SELECT id, api_id, environment, base_release_no, state, proposed_by, proposed_via,
		       definition_json, definition_hash, policy_hash, risk_json, created_at, updated_at
		FROM candidates
	`
	var args []any
	if strings.TrimSpace(apiID) != "" {
		query += ` WHERE api_id = $1`
		args = append(args, apiID)
	}
	query += ` ORDER BY created_at DESC`

	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []store.CandidateRecord
	for rows.Next() {
		var c store.CandidateRecord
		if err := rows.Scan(&c.ID, &c.APIID, &c.Environment, &c.BaseReleaseNo, &c.State, &c.ProposedBy, &c.ProposedVia,
			&c.DefinitionJSON, &c.DefinitionHash, &c.PolicyHash, &c.RiskJSON, &c.CreatedAt, &c.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) UpdateCandidateState(ctx context.Context, id, state string, riskJSON json.RawMessage) error {
	now := time.Now().UTC()
	if len(riskJSON) > 0 {
		_, err := s.pool.Exec(ctx, `UPDATE candidates SET state = $1, risk_json = $2::jsonb, updated_at = $3 WHERE id = $4`, state, riskJSON, now, id)
		return err
	}
	_, err := s.pool.Exec(ctx, `UPDATE candidates SET state = $1, updated_at = $2 WHERE id = $3`, state, now, id)
	return err
}

func (s *Store) CreateApproval(ctx context.Context, app store.ApprovalRecord) error {
	now := time.Now().UTC()
	_, err := s.pool.Exec(ctx, `
		INSERT INTO approvals (id, candidate_id, api_id, environment, definition_hash, policy_hash, base_release_no, reviewer_id, decision, comment, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
	`, app.ID, app.CandidateID, app.APIID, app.Environment, app.DefinitionHash, app.PolicyHash, app.BaseReleaseNo, app.ReviewerID, app.Decision, app.Comment, now)
	return err
}

func (s *Store) ListApprovals(ctx context.Context, candidateID string) ([]store.ApprovalRecord, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, candidate_id, api_id, environment, definition_hash, policy_hash, base_release_no, reviewer_id, decision, comment, created_at
		FROM approvals WHERE candidate_id = $1 ORDER BY created_at DESC
	`, candidateID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []store.ApprovalRecord
	for rows.Next() {
		var a store.ApprovalRecord
		if err := rows.Scan(&a.ID, &a.CandidateID, &a.APIID, &a.Environment, &a.DefinitionHash, &a.PolicyHash, &a.BaseReleaseNo, &a.ReviewerID, &a.Decision, &a.Comment, &a.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) AcquireEditLock(ctx context.Context, apiID, holderID, holderName string, ttl time.Duration) (*store.EditLockRecord, error) {
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	now := time.Now().UTC()
	var cur store.EditLockRecord
	err = tx.QueryRow(ctx, `SELECT api_id, holder_id, holder_name, expires_at, updated_at FROM edit_locks WHERE api_id = $1 FOR UPDATE`, apiID).
		Scan(&cur.APIID, &cur.HolderID, &cur.HolderName, &cur.ExpiresAt, &cur.UpdatedAt)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	if err == nil && cur.HolderID != holderID && cur.ExpiresAt.After(now) {
		return &cur, store.ErrEditLockHeld
	}

	next := store.EditLockRecord{
		APIID:      apiID,
		HolderID:   holderID,
		HolderName: holderName,
		ExpiresAt:  now.Add(ttl),
		UpdatedAt:  now,
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO edit_locks (api_id, holder_id, holder_name, expires_at, updated_at)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT(api_id) DO UPDATE SET
			holder_id = EXCLUDED.holder_id,
			holder_name = EXCLUDED.holder_name,
			expires_at = EXCLUDED.expires_at,
			updated_at = EXCLUDED.updated_at
	`, next.APIID, next.HolderID, next.HolderName, next.ExpiresAt, next.UpdatedAt)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return &next, nil
}

func (s *Store) GetEditLock(ctx context.Context, apiID string) (*store.EditLockRecord, error) {
	var cur store.EditLockRecord
	err := s.pool.QueryRow(ctx, `SELECT api_id, holder_id, holder_name, expires_at, updated_at FROM edit_locks WHERE api_id = $1`, apiID).
		Scan(&cur.APIID, &cur.HolderID, &cur.HolderName, &cur.ExpiresAt, &cur.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !cur.ExpiresAt.After(time.Now().UTC()) {
		return nil, nil
	}
	return &cur, nil
}

func (s *Store) ReleaseEditLock(ctx context.Context, apiID, holderID string, force bool) error {
	if force {
		_, err := s.pool.Exec(ctx, `DELETE FROM edit_locks WHERE api_id = $1`, apiID)
		return err
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM edit_locks WHERE api_id = $1 AND holder_id = $2`, apiID, holderID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		cur, gErr := s.GetEditLock(ctx, apiID)
		if gErr != nil {
			return gErr
		}
		if cur != nil && cur.HolderID != holderID {
			return store.ErrEditLockHeld
		}
	}
	return nil
}

func (s *Store) ListConsumers(ctx context.Context) ([]store.ConsumerRecord, error) {
	rows, err := s.pool.Query(ctx, `SELECT id, name, kind, COALESCE(team,''), status, revoked_at, created_at, updated_at FROM consumers ORDER BY id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []store.ConsumerRecord
	for rows.Next() {
		var c store.ConsumerRecord
		if err := rows.Scan(&c.ID, &c.Name, &c.Kind, &c.Team, &c.Status, &c.RevokedAt, &c.CreatedAt, &c.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) ListConsumerCredentials(ctx context.Context, consumerID string) ([]store.ConsumerCredentialRecord, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, consumer_id, name, prefix, revoked_at, expires_at, created_at
		FROM consumer_credentials WHERE consumer_id = $1 ORDER BY created_at DESC
	`, consumerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []store.ConsumerCredentialRecord
	for rows.Next() {
		var cr store.ConsumerCredentialRecord
		if err := rows.Scan(&cr.ID, &cr.ConsumerID, &cr.Name, &cr.Prefix, &cr.RevokedAt, &cr.ExpiresAt, &cr.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, cr)
	}
	return out, rows.Err()
}

func (s *Store) ListAccounts(ctx context.Context) ([]store.AccountRecord, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, name, kind, roles_json, COALESCE(team,''), COALESCE(department,''), COALESCE(region,''), status, created_at, updated_at
		FROM accounts ORDER BY id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []store.AccountRecord
	for rows.Next() {
		var a store.AccountRecord
		var rolesRaw []byte
		if err := rows.Scan(&a.ID, &a.Name, &a.Kind, &rolesRaw, &a.Team, &a.Department, &a.Region, &a.Status, &a.CreatedAt, &a.UpdatedAt); err != nil {
			return nil, err
		}
		_ = json.Unmarshal(rolesRaw, &a.Roles)
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) CreateSession(ctx context.Context, sess store.SessionRecord) error {
	now := time.Now().UTC()
	_, err := s.pool.Exec(ctx, `
		INSERT INTO sessions (id, account_id, csrf_token, expires_at, created_at)
		VALUES ($1, $2, $3, $4, $5)
	`, sess.ID, sess.AccountID, sess.CSRFToken, sess.ExpiresAt, now)
	return err
}

func (s *Store) GetSession(ctx context.Context, id string) (*store.SessionRecord, error) {
	var sess store.SessionRecord
	err := s.pool.QueryRow(ctx, `
		SELECT id, account_id, csrf_token, expires_at, created_at FROM sessions WHERE id = $1
	`, id).Scan(&sess.ID, &sess.AccountID, &sess.CSRFToken, &sess.ExpiresAt, &sess.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !sess.ExpiresAt.After(time.Now().UTC()) {
		return nil, nil
	}
	return &sess, nil
}

func (s *Store) DeleteSession(ctx context.Context, id string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM sessions WHERE id = $1`, id)
	return err
}
