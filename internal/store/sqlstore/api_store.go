package sqlstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	"github.com/bastionsql/bastionsql/internal/store"
)

func (s *Store) UpsertAPI(ctx context.Context, api store.APIRecord) error {
	now := s.timeArg(time.Now().UTC())
	return s.execBump(ctx, "api.upserted", api.ID, "", "", `
		INSERT INTO apis (id, name, owner_team, owner_id, active_release_no, acceptance_cases_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, owner_team=excluded.owner_team, owner_id=excluded.owner_id,
			active_release_no=excluded.active_release_no, acceptance_cases_json=excluded.acceptance_cases_json, updated_at=excluded.updated_at
	`, api.ID, api.Name, nullStr(api.OwnerTeam), nullStr(api.OwnerID), api.ActiveReleaseNo, defStr(api.AcceptanceCases, "[]"), now, now)
}

func scanAPI(r rowScanner) (store.APIRecord, error) {
	var a store.APIRecord
	var team, oid sql.NullString
	var cAt, uAt flexTime
	err := r.Scan(&a.ID, &a.Name, &team, &oid, &a.ActiveReleaseNo, &a.AcceptanceCases, &cAt, &uAt)
	a.OwnerTeam, a.OwnerID, a.CreatedAt, a.UpdatedAt = team.String, oid.String, cAt.T, uAt.T
	return a, err
}

func (s *Store) GetAPI(ctx context.Context, id string) (*store.APIRecord, error) {
	return queryOne(ctx, s.ro(), s.q(`SELECT id, name, owner_team, owner_id, active_release_no, `+s.textCast("acceptance_cases_json")+`, created_at, updated_at FROM apis WHERE id = ?`), scanAPI, id)
}
func (s *Store) ListAPIs(ctx context.Context) ([]store.APIRecord, error) {
	return queryAll(ctx, s.ro(), `SELECT id, name, owner_team, owner_id, active_release_no, `+s.textCast("acceptance_cases_json")+`, created_at, updated_at FROM apis ORDER BY id ASC`, scanAPI)
}

func (s *Store) CreateRelease(ctx context.Context, rel store.ReleaseRecord) error {
	env := environment.Default(rel.Environment)
	defJSON := "{}"
	if len(rel.DefinitionJSON) > 0 {
		defJSON = string(rel.DefinitionJSON)
	}
	return s.execBump(ctx, "release.activated", rel.APIID, "", env,
		`INSERT INTO releases (api_id, release_no, environment, candidate_id, definition_json, definition_hash, created_by, created_at) VALUES (?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?)`,
		rel.APIID, rel.ReleaseNo, env, nullStr(rel.CandidateID), defJSON, rel.DefinitionHash, rel.CreatedBy, s.timeArg(time.Now().UTC()))
}

func (s *Store) releaseCols() string {
	return `api_id, release_no, environment, candidate_id, ` + s.textCast("definition_json") + `, definition_hash, created_by, created_at`
}
func scanRelease(r rowScanner) (store.ReleaseRecord, error) {
	var rel store.ReleaseRecord
	var candID sql.NullString
	var defStr string
	var cAt flexTime
	err := r.Scan(&rel.APIID, &rel.ReleaseNo, &rel.Environment, &candID, &defStr, &rel.DefinitionHash, &rel.CreatedBy, &cAt)
	rel.CandidateID, rel.DefinitionJSON, rel.CreatedAt = candID.String, json.RawMessage(defStr), cAt.T
	return rel, err
}
func (s *Store) GetActiveRelease(ctx context.Context, apiID, env string) (*store.ReleaseRecord, error) {
	return queryOne(ctx, s.ro(), s.q(`SELECT `+s.releaseCols()+` FROM releases WHERE api_id = ? AND environment = ? ORDER BY release_no DESC LIMIT 1`), scanRelease, apiID, environment.Default(env))
}
func (s *Store) ListActiveReleases(ctx context.Context) ([]store.ReleaseRecord, error) {
	return queryAll(ctx, s.ro(), `SELECT `+s.releaseCols()+` FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY api_id, environment ORDER BY release_no DESC) AS rn FROM releases) r WHERE rn = 1 ORDER BY api_id ASC, environment ASC`, scanRelease)
}
func (s *Store) ListReleases(ctx context.Context, apiID, env string) ([]store.ReleaseRecord, error) {
	q, args := `SELECT `+s.releaseCols()+` FROM releases WHERE api_id = ?`, []any{apiID}
	if env = environment.Normalize(env); env != "" {
		q, args = q+` AND environment = ?`, append(args, env)
	}
	return queryAll(ctx, s.ro(), s.q(q+` ORDER BY release_no DESC, environment ASC`), scanRelease, args...)
}
func (s *Store) GetReleaseVersion(ctx context.Context, apiID, env string, releaseNo int) (*store.ReleaseRecord, error) {
	return queryOne(ctx, s.ro(), s.q(`SELECT `+s.releaseCols()+` FROM releases WHERE api_id = ? AND environment = ? AND release_no = ?`), scanRelease, apiID, environment.Default(env), releaseNo)
}

func (s *Store) CreateCandidate(ctx context.Context, c store.CandidateRecord) error {
	now := s.timeArg(time.Now().UTC())
	defJSON, riskJSON := "{}", "{}"
	if len(c.DefinitionJSON) > 0 {
		defJSON = string(c.DefinitionJSON)
	}
	if len(c.RiskJSON) > 0 {
		riskJSON = string(c.RiskJSON)
	}
	_, err := s.db.ExecContext(ctx, s.q(`
		INSERT INTO candidates (id, api_id, environment, base_release_no, state, proposed_by, proposed_via, definition_json, definition_hash, policy_hash, risk_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, `+s.jsonCast("?")+`, ?, ?)
	`), c.ID, c.APIID, environment.Default(c.Environment), c.BaseReleaseNo, c.State, c.ProposedBy, defStr(c.ProposedVia, "http"), defJSON, c.DefinitionHash, c.PolicyHash, riskJSON, now, now)
	return err
}
func scanCandidate(r rowScanner) (store.CandidateRecord, error) {
	var c store.CandidateRecord
	var defStr, riskStr string
	var cAt, uAt flexTime
	err := r.Scan(&c.ID, &c.APIID, &c.Environment, &c.BaseReleaseNo, &c.State, &c.ProposedBy, &c.ProposedVia, &defStr, &c.DefinitionHash, &c.PolicyHash, &riskStr, &cAt, &uAt)
	c.DefinitionJSON, c.RiskJSON, c.CreatedAt, c.UpdatedAt = json.RawMessage(defStr), json.RawMessage(riskStr), cAt.T, uAt.T
	return c, err
}
func (s *Store) candCols() string {
	return `id, api_id, environment, base_release_no, state, proposed_by, proposed_via, ` + s.textCast("definition_json") + `, definition_hash, policy_hash, ` + s.textCast("risk_json") + `, created_at, updated_at`
}
func (s *Store) GetCandidate(ctx context.Context, id string) (*store.CandidateRecord, error) {
	return queryOne(ctx, s.db, s.q(`SELECT `+s.candCols()+` FROM candidates WHERE id = ?`), scanCandidate, id)
}
func (s *Store) ListCandidates(ctx context.Context, apiID string) ([]store.CandidateRecord, error) {
	q, args := `SELECT `+s.candCols()+` FROM candidates`, []any(nil)
	if strings.TrimSpace(apiID) != "" {
		q, args = q+` WHERE api_id = ?`, append(args, apiID)
	}
	return queryAll(ctx, s.db, s.q(q+` ORDER BY created_at DESC`), scanCandidate, args...)
}
func (s *Store) UpdateCandidateState(ctx context.Context, id, state string, riskJSON json.RawMessage) error {
	now := s.timeArg(time.Now().UTC())
	if len(riskJSON) > 0 {
		_, err := s.db.ExecContext(ctx, s.q(`UPDATE candidates SET state = ?, risk_json = `+s.jsonCast("?")+`, updated_at = ? WHERE id = ?`), state, string(riskJSON), now, id)
		return err
	}
	_, err := s.db.ExecContext(ctx, s.q(`UPDATE candidates SET state = ?, updated_at = ? WHERE id = ?`), state, now, id)
	return err
}

func (s *Store) CreateApproval(ctx context.Context, a store.ApprovalRecord) error {
	_, err := s.db.ExecContext(ctx, s.q(`INSERT INTO approvals (id, candidate_id, api_id, environment, definition_hash, policy_hash, base_release_no, reviewer_id, decision, comment, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
		a.ID, a.CandidateID, a.APIID, a.Environment, a.DefinitionHash, a.PolicyHash, a.BaseReleaseNo, a.ReviewerID, a.Decision, a.Comment, s.timeArg(time.Now().UTC()))
	return err
}
func (s *Store) ListApprovals(ctx context.Context, candidateID string) ([]store.ApprovalRecord, error) {
	return queryAll(ctx, s.db, s.q(`SELECT id, candidate_id, api_id, environment, definition_hash, policy_hash, base_release_no, reviewer_id, decision, comment, created_at FROM approvals WHERE candidate_id = ? ORDER BY created_at DESC`),
		func(r rowScanner) (store.ApprovalRecord, error) {
			var a store.ApprovalRecord
			var cAt flexTime
			err := r.Scan(&a.ID, &a.CandidateID, &a.APIID, &a.Environment, &a.DefinitionHash, &a.PolicyHash, &a.BaseReleaseNo, &a.ReviewerID, &a.Decision, &a.Comment, &cAt)
			a.CreatedAt = cAt.T
			return a, err
		}, candidateID)
}
