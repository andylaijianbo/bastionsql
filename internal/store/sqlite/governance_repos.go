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

func (s *Store) ReEncryptAllDatasources(ctx context.Context) (int, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.QueryContext(ctx, `SELECT id, encrypted_connection FROM datasources`)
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
			_ = rows.Close()
			return 0, err
		}
		items = append(items, it)
	}
	if err := rows.Close(); err != nil {
		return 0, err
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}

	now := time.Now().UTC().Format(time.RFC3339Nano)
	count := 0
	for _, it := range items {
		reenc, _, err := s.keyRing.ReEncrypt(it.enc)
		if err != nil {
			return 0, err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE datasources SET encrypted_connection = ?, updated_at = ? WHERE id = ?`, reenc, now, it.id); err != nil {
			return 0, err
		}
		count++
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return count, nil
}

func (s *Store) ListAPIs(ctx context.Context) ([]store.APIRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, name, owner_team, owner_id, active_release_no, acceptance_cases_json, created_at, updated_at
		FROM apis
		ORDER BY id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []store.APIRecord
	for rows.Next() {
		var a store.APIRecord
		var team, ownerID sql.NullString
		var createdStr, updatedStr string
		if err := rows.Scan(&a.ID, &a.Name, &team, &ownerID, &a.ActiveReleaseNo, &a.AcceptanceCases, &createdStr, &updatedStr); err != nil {
			return nil, err
		}
		a.OwnerTeam = team.String
		a.OwnerID = ownerID.String
		a.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
		a.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedStr)
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) ListReleases(ctx context.Context, apiID, env string) ([]store.ReleaseRecord, error) {
	query := `
		SELECT api_id, release_no, environment, candidate_id, definition_json, definition_hash, created_by, created_at
		FROM releases WHERE api_id = ?
	`
	args := []any{apiID}
	if strings.TrimSpace(env) != "" {
		query += ` AND environment = ?`
		args = append(args, env)
	}
	query += ` ORDER BY release_no DESC, environment ASC`

	rows, err := s.db.QueryContext(ctx, query, args...)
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

func (s *Store) GetReleaseVersion(ctx context.Context, apiID, env string, releaseNo int) (*store.ReleaseRecord, error) {
	var rel store.ReleaseRecord
	var candID sql.NullString
	var defStr, createdStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT api_id, release_no, environment, candidate_id, definition_json, definition_hash, created_by, created_at
		FROM releases
		WHERE api_id = ? AND environment = ? AND release_no = ?
	`, apiID, env, releaseNo).Scan(&rel.APIID, &rel.ReleaseNo, &rel.Environment, &candID, &defStr, &rel.DefinitionHash, &rel.CreatedBy, &createdStr)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	rel.CandidateID = candID.String
	rel.DefinitionJSON = json.RawMessage(defStr)
	rel.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	return &rel, nil
}

func (s *Store) CreateCandidate(ctx context.Context, cand store.CandidateRecord) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if cand.ProposedVia == "" {
		cand.ProposedVia = "http"
	}
	riskStr := "{}"
	if len(cand.RiskJSON) > 0 {
		riskStr = string(cand.RiskJSON)
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO candidates (
			id, api_id, environment, base_release_no, state, proposed_by, proposed_via,
			definition_json, definition_hash, policy_hash, risk_json, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, cand.ID, cand.APIID, cand.Environment, cand.BaseReleaseNo, cand.State, cand.ProposedBy, cand.ProposedVia,
		string(cand.DefinitionJSON), cand.DefinitionHash, cand.PolicyHash, riskStr, now, now)
	return err
}

func (s *Store) GetCandidate(ctx context.Context, id string) (*store.CandidateRecord, error) {
	var c store.CandidateRecord
	var defStr, riskStr, createdStr, updatedStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT id, api_id, environment, base_release_no, state, proposed_by, proposed_via,
		       definition_json, definition_hash, policy_hash, risk_json, created_at, updated_at
		FROM candidates WHERE id = ?
	`, id).Scan(&c.ID, &c.APIID, &c.Environment, &c.BaseReleaseNo, &c.State, &c.ProposedBy, &c.ProposedVia,
		&defStr, &c.DefinitionHash, &c.PolicyHash, &riskStr, &createdStr, &updatedStr)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	c.DefinitionJSON = json.RawMessage(defStr)
	c.RiskJSON = json.RawMessage(riskStr)
	c.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	c.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedStr)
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
		query += ` WHERE api_id = ?`
		args = append(args, apiID)
	}
	query += ` ORDER BY created_at DESC`

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []store.CandidateRecord
	for rows.Next() {
		var c store.CandidateRecord
		var defStr, riskStr, createdStr, updatedStr string
		if err := rows.Scan(&c.ID, &c.APIID, &c.Environment, &c.BaseReleaseNo, &c.State, &c.ProposedBy, &c.ProposedVia,
			&defStr, &c.DefinitionHash, &c.PolicyHash, &riskStr, &createdStr, &updatedStr); err != nil {
			return nil, err
		}
		c.DefinitionJSON = json.RawMessage(defStr)
		c.RiskJSON = json.RawMessage(riskStr)
		c.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
		c.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedStr)
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) UpdateCandidateState(ctx context.Context, id, state string, riskJSON json.RawMessage) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if len(riskJSON) > 0 {
		_, err := s.db.ExecContext(ctx, `UPDATE candidates SET state = ?, risk_json = ?, updated_at = ? WHERE id = ?`, state, string(riskJSON), now, id)
		return err
	}
	_, err := s.db.ExecContext(ctx, `UPDATE candidates SET state = ?, updated_at = ? WHERE id = ?`, state, now, id)
	return err
}

func (s *Store) CreateApproval(ctx context.Context, app store.ApprovalRecord) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO approvals (id, candidate_id, api_id, environment, definition_hash, policy_hash, base_release_no, reviewer_id, decision, comment, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, app.ID, app.CandidateID, app.APIID, app.Environment, app.DefinitionHash, app.PolicyHash, app.BaseReleaseNo, app.ReviewerID, app.Decision, app.Comment, now)
	return err
}

func (s *Store) ListApprovals(ctx context.Context, candidateID string) ([]store.ApprovalRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, candidate_id, api_id, environment, definition_hash, policy_hash, base_release_no, reviewer_id, decision, comment, created_at
		FROM approvals WHERE candidate_id = ? ORDER BY created_at DESC
	`, candidateID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []store.ApprovalRecord
	for rows.Next() {
		var a store.ApprovalRecord
		var createdStr string
		if err := rows.Scan(&a.ID, &a.CandidateID, &a.APIID, &a.Environment, &a.DefinitionHash, &a.PolicyHash, &a.BaseReleaseNo, &a.ReviewerID, &a.Decision, &a.Comment, &createdStr); err != nil {
			return nil, err
		}
		a.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) AcquireEditLock(ctx context.Context, apiID, holderID, holderName string, ttl time.Duration) (*store.EditLockRecord, error) {
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	now := time.Now().UTC()
	var cur store.EditLockRecord
	var expStr, updStr string
	err = tx.QueryRowContext(ctx, `SELECT api_id, holder_id, holder_name, expires_at, updated_at FROM edit_locks WHERE api_id = ?`, apiID).
		Scan(&cur.APIID, &cur.HolderID, &cur.HolderName, &expStr, &updStr)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if err == nil {
		cur.ExpiresAt, _ = time.Parse(time.RFC3339Nano, expStr)
		cur.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updStr)
		if cur.HolderID != holderID && cur.ExpiresAt.After(now) {
			return &cur, store.ErrEditLockHeld
		}
	}

	next := store.EditLockRecord{
		APIID:      apiID,
		HolderID:   holderID,
		HolderName: holderName,
		ExpiresAt:  now.Add(ttl),
		UpdatedAt:  now,
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO edit_locks (api_id, holder_id, holder_name, expires_at, updated_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(api_id) DO UPDATE SET
			holder_id = excluded.holder_id,
			holder_name = excluded.holder_name,
			expires_at = excluded.expires_at,
			updated_at = excluded.updated_at
	`, next.APIID, next.HolderID, next.HolderName, next.ExpiresAt.Format(time.RFC3339Nano), next.UpdatedAt.Format(time.RFC3339Nano))
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &next, nil
}

func (s *Store) GetEditLock(ctx context.Context, apiID string) (*store.EditLockRecord, error) {
	var cur store.EditLockRecord
	var expStr, updStr string
	err := s.db.QueryRowContext(ctx, `SELECT api_id, holder_id, holder_name, expires_at, updated_at FROM edit_locks WHERE api_id = ?`, apiID).
		Scan(&cur.APIID, &cur.HolderID, &cur.HolderName, &expStr, &updStr)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	cur.ExpiresAt, _ = time.Parse(time.RFC3339Nano, expStr)
	cur.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updStr)
	if !cur.ExpiresAt.After(time.Now().UTC()) {
		return nil, nil
	}
	return &cur, nil
}

func (s *Store) ReleaseEditLock(ctx context.Context, apiID, holderID string, force bool) error {
	if force {
		_, err := s.db.ExecContext(ctx, `DELETE FROM edit_locks WHERE api_id = ?`, apiID)
		return err
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM edit_locks WHERE api_id = ? AND holder_id = ?`, apiID, holderID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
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
	rows, err := s.db.QueryContext(ctx, `SELECT id, name, kind, team, status, revoked_at, created_at, updated_at FROM consumers ORDER BY id ASC`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []store.ConsumerRecord
	for rows.Next() {
		var c store.ConsumerRecord
		var team, revStr sql.NullString
		var createdStr, updatedStr string
		if err := rows.Scan(&c.ID, &c.Name, &c.Kind, &team, &c.Status, &revStr, &createdStr, &updatedStr); err != nil {
			return nil, err
		}
		c.Team = team.String
		c.RevokedAt = parseNullTime(revStr)
		c.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
		c.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedStr)
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) ListConsumerCredentials(ctx context.Context, consumerID string) ([]store.ConsumerCredentialRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, consumer_id, name, prefix, revoked_at, expires_at, created_at
		FROM consumer_credentials WHERE consumer_id = ? ORDER BY created_at DESC
	`, consumerID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []store.ConsumerCredentialRecord
	for rows.Next() {
		var cr store.ConsumerCredentialRecord
		var revStr, expStr sql.NullString
		var createdStr string
		if err := rows.Scan(&cr.ID, &cr.ConsumerID, &cr.Name, &cr.Prefix, &revStr, &expStr, &createdStr); err != nil {
			return nil, err
		}
		cr.RevokedAt = parseNullTime(revStr)
		cr.ExpiresAt = parseNullTime(expStr)
		cr.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
		out = append(out, cr)
	}
	return out, rows.Err()
}

func (s *Store) ListAccounts(ctx context.Context) ([]store.AccountRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, name, kind, roles_json, team, department, region, status, created_at, updated_at
		FROM accounts ORDER BY id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []store.AccountRecord
	for rows.Next() {
		var a store.AccountRecord
		var rolesStr, createdStr, updatedStr string
		var team, dept, reg sql.NullString
		if err := rows.Scan(&a.ID, &a.Name, &a.Kind, &rolesStr, &team, &dept, &reg, &a.Status, &createdStr, &updatedStr); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(rolesStr), &a.Roles)
		a.Team = team.String
		a.Department = dept.String
		a.Region = reg.String
		a.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
		a.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedStr)
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) CreateSession(ctx context.Context, sess store.SessionRecord) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO sessions (id, account_id, csrf_token, expires_at, created_at)
		VALUES (?, ?, ?, ?, ?)
	`, sess.ID, sess.AccountID, sess.CSRFToken, sess.ExpiresAt.UTC().Format(time.RFC3339Nano), now)
	return err
}

func (s *Store) GetSession(ctx context.Context, id string) (*store.SessionRecord, error) {
	var sess store.SessionRecord
	var expStr, createdStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT id, account_id, csrf_token, expires_at, created_at FROM sessions WHERE id = ?
	`, id).Scan(&sess.ID, &sess.AccountID, &sess.CSRFToken, &expStr, &createdStr)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	sess.ExpiresAt, _ = time.Parse(time.RFC3339Nano, expStr)
	sess.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	if !sess.ExpiresAt.After(time.Now().UTC()) {
		return nil, nil
	}
	return &sess, nil
}

func (s *Store) DeleteSession(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM sessions WHERE id = ?`, id)
	return err
}
