package sqlstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func (s *Store) UpsertAPI(ctx context.Context, api store.APIRecord) error {
	now := s.timeArg(time.Now().UTC())
	draft, draftAt := nullStr(string(api.DraftDefinitionJSON)), s.nullTimeArg(api.DraftUpdatedAt)
	return s.execBump(ctx, "api.upserted", api.ID, "", "", `
		INSERT INTO apis (id, name, owner_team, owner_id, active_release_no, acceptance_cases_json,
			draft_definition_json, draft_updated_by, draft_updated_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, `+s.jsonCast("?")+`, `+s.jsonCast("?")+`, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, owner_team=excluded.owner_team, owner_id=excluded.owner_id,
			active_release_no=excluded.active_release_no, acceptance_cases_json=excluded.acceptance_cases_json, updated_at=excluded.updated_at
	`, api.ID, api.Name, nullStr(api.OwnerTeam), nullStr(api.OwnerID), api.ActiveReleaseNo, defStr(api.AcceptanceCases, "[]"),
		draft, api.DraftUpdatedBy, draftAt, now, now)
}

// PutAPIDraft writes authoring state atomically. An omitted case list leaves
// concurrent appends intact. Ownership and release state belong to other operations.
func (s *Store) PutAPIDraft(ctx context.Context, a store.APIRecord, createOnly bool) (*store.APIRecord, error) {
	now := s.timeArg(time.Now().UTC())
	conflict := "DO NOTHING"
	if !createOnly {
		conflict = `DO UPDATE SET name=excluded.name, draft_definition_json=excluded.draft_definition_json,
			draft_updated_by=excluded.draft_updated_by, draft_updated_at=excluded.draft_updated_at, updated_at=excluded.updated_at`
		if a.AcceptanceCases != "" {
			conflict += ", acceptance_cases_json=excluded.acceptance_cases_json"
		}
	}
	rec, err := queryOne(ctx, s.db, s.q(`INSERT INTO apis
		(id, name, owner_team, owner_id, active_release_no, acceptance_cases_json, draft_definition_json, draft_updated_by, draft_updated_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, 0, `+s.jsonCast("?")+`, `+s.jsonCast("?")+`, ?, ?, ?, ?)
		ON CONFLICT(id) `+conflict+" RETURNING "+s.apiCols()), scanAPI, a.ID, a.Name, nullStr(a.OwnerTeam), nullStr(a.OwnerID),
		defStr(a.AcceptanceCases, "[]"), string(a.DraftDefinitionJSON), a.DraftUpdatedBy, now, now, now)
	if err == nil && rec != nil {
		s.bump(ctx, "api.upserted", a.ID, "", "")
	}
	return rec, err
}

// Append without a read/replace race with another author or a normal draft save.
func (s *Store) AppendAcceptanceCase(ctx context.Context, apiID, name string, testCase json.RawMessage) (bool, error) {
	q := `UPDATE apis SET acceptance_cases_json=json_insert(COALESCE(NULLIF(acceptance_cases_json,'null'),'[]'), '$[#]', json(?)), updated_at=?
		WHERE id=? AND NOT EXISTS (SELECT 1 FROM json_each(apis.acceptance_cases_json) WHERE json_extract(value,'$.name')=?)`
	if s.dialect.IsPG() {
		q = `UPDATE apis SET acceptance_cases_json=COALESCE(NULLIF(acceptance_cases_json,'null'::jsonb),'[]'::jsonb) || jsonb_build_array(?::jsonb), updated_at=?
			WHERE id=? AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(NULLIF(apis.acceptance_cases_json,'null'::jsonb),'[]'::jsonb)) AS c WHERE c->>'name'=?)`
	}
	res, err := s.db.ExecContext(ctx, s.q(q), string(testCase), s.timeArg(time.Now().UTC()), apiID, name)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if n == 1 {
		s.bump(ctx, "api.acceptance_case_added", apiID, "", "")
	}
	return n == 1, err
}

// SaveAPIDraft stores authoring state without touching release metadata. The
// draft survives restarts and is returned by GetAPI so editors can reopen it.
func (s *Store) SaveAPIDraft(ctx context.Context, apiID string, def json.RawMessage, updatedBy string) error {
	now := s.timeArg(time.Now().UTC())
	res, err := s.db.ExecContext(ctx, s.q(`
		UPDATE apis SET draft_definition_json = `+s.jsonCast("?")+`, draft_updated_by = ?, draft_updated_at = ?, updated_at = ?
		WHERE id = ?`), string(def), updatedBy, now, now, apiID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

func (s *Store) apiCols() string {
	return `id, name, owner_team, owner_id, active_release_no, ` + s.textCast("acceptance_cases_json") + `, ` +
		s.textCast("draft_definition_json") + `, draft_updated_by, draft_updated_at, created_at, updated_at`
}

func scanAPI(r rowScanner) (store.APIRecord, error) {
	var a store.APIRecord
	var team, oid, draft, draftBy sql.NullString
	var draftAt, cAt, uAt flexTime
	err := r.Scan(&a.ID, &a.Name, &team, &oid, &a.ActiveReleaseNo, &a.AcceptanceCases,
		&draft, &draftBy, &draftAt, &cAt, &uAt)
	a.OwnerTeam, a.OwnerID, a.DraftUpdatedBy = team.String, oid.String, draftBy.String
	a.DraftDefinitionJSON, a.DraftUpdatedAt = json.RawMessage(draft.String), draftAt.Ptr()
	a.CreatedAt, a.UpdatedAt = cAt.T, uAt.T
	return a, err
}

func (s *Store) GetAPI(ctx context.Context, id string) (*store.APIRecord, error) {
	return queryOne(ctx, s.ro(), s.q(`SELECT `+s.apiCols()+` FROM apis WHERE id = ?`), scanAPI, id)
}
func (s *Store) ListAPIs(ctx context.Context) ([]store.APIRecord, error) {
	return queryAll(ctx, s.ro(), `SELECT `+s.apiCols()+` FROM apis ORDER BY id ASC`, scanAPI)
}

func (s *Store) CreateRelease(ctx context.Context, rel store.ReleaseRecord) error {
	if err := s.insertRelease(ctx, s.db, rel); err != nil {
		return err
	}
	s.bump(ctx, "release.activated", rel.APIID, "", environment.Default(rel.Environment))
	return nil
}

func (s *Store) insertRelease(ctx context.Context, writer sqlWriter, rel store.ReleaseRecord) error {
	env := environment.Default(rel.Environment)
	defJSON := "{}"
	if len(rel.DefinitionJSON) > 0 {
		defJSON = string(rel.DefinitionJSON)
	}
	_, err := writer.ExecContext(ctx, s.q(
		`INSERT INTO releases (api_id, release_no, environment, candidate_id, definition_json, definition_hash, created_by, created_at) VALUES (?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?)`),
		rel.APIID, rel.ReleaseNo, env, nullStr(rel.CandidateID), defJSON, rel.DefinitionHash, rel.CreatedBy, s.timeArg(time.Now().UTC()))
	return err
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
	return queryOne(ctx, s.db, s.q(`SELECT `+s.releaseCols()+` FROM releases WHERE api_id = ? AND environment = ? AND release_no = ?`), scanRelease, apiID, environment.Default(env), releaseNo)
}

func (s *Store) CreateCandidate(ctx context.Context, c store.CandidateRecord, details map[string]any) error {
	tx, err := s.beginAuditTx(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = s.insertCandidate(ctx, tx, c); err != nil {
		return err
	}
	if err = tx.queueAuditChange(c.ProposedBy, store.AuditCandidateProposed, "candidate", c.ID, "Release candidate proposed", details); err != nil {
		return err
	}
	return tx.commit(ctx)
}

type sqlWriter interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

func (s *Store) insertCandidate(ctx context.Context, db sqlWriter, c store.CandidateRecord) error {
	now := s.timeArg(time.Now().UTC())
	defJSON, riskJSON := "{}", "{}"
	if len(c.DefinitionJSON) > 0 {
		defJSON = string(c.DefinitionJSON)
	}
	if len(c.RiskJSON) > 0 {
		riskJSON = string(c.RiskJSON)
	}
	_, err := db.ExecContext(ctx, s.q(`
		INSERT INTO candidates (id, api_id, environment, base_release_no, state, proposed_by, proposed_via, definition_json, definition_hash, policy_hash, risk_json, acceptance_cases_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, `+s.jsonCast("?")+`, `+s.jsonCast("?")+`, ?, ?)
	`), c.ID, c.APIID, environment.Default(c.Environment), c.BaseReleaseNo, c.State, c.ProposedBy, defStr(c.ProposedVia, "http"), defJSON, c.DefinitionHash, c.PolicyHash, riskJSON, defStr(c.AcceptanceCases, "[]"), now, now)
	return err
}
func scanCandidate(r rowScanner) (store.CandidateRecord, error) {
	var c store.CandidateRecord
	var defStr, riskStr, casesStr string
	var cAt, uAt flexTime
	err := r.Scan(&c.ID, &c.APIID, &c.Environment, &c.BaseReleaseNo, &c.State, &c.ProposedBy, &c.ProposedVia, &defStr, &c.DefinitionHash, &c.PolicyHash, &riskStr, &casesStr, &cAt, &uAt)
	c.DefinitionJSON, c.RiskJSON, c.AcceptanceCases = json.RawMessage(defStr), json.RawMessage(riskStr), casesStr
	c.CreatedAt, c.UpdatedAt = cAt.T, uAt.T
	return c, err
}
func (s *Store) candCols() string {
	return `id, api_id, environment, base_release_no, state, proposed_by, proposed_via, ` + s.textCast("definition_json") + `, definition_hash, policy_hash, ` + s.textCast("risk_json") + `, ` + s.textCast("acceptance_cases_json") + `, created_at, updated_at`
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
		res, err := s.db.ExecContext(ctx, s.q(`UPDATE candidates SET risk_json = `+s.jsonCast("?")+`, updated_at = ? WHERE id = ? AND state IN ('`+store.CandidateProposed+`','`+store.CandidateApproved+`')`), string(riskJSON), now, id)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err == nil && n == 0 {
			return berr.New(berr.CodeApprovalStale, "Candidate closed before acceptance completed")
		}
		return err
	}
	_, err := s.db.ExecContext(ctx, s.q(`UPDATE candidates SET state = ?, updated_at = ? WHERE id = ?`), state, now, id)
	return err
}

// Serialize the vote, quorum calculation, candidate state and signed review evidence.
func (s *Store) ReviewCandidate(ctx context.Context, a store.ApprovalRecord, required int) (string, error) {
	tx, err := s.beginAuditTx(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var state string
	stateQuery := s.q("SELECT state FROM candidates WHERE id=?")
	if s.dialect.IsPG() {
		// Serialize concurrent reviews of the same candidate on PG. SQLite
		// already serializes write transactions.
		stateQuery += " FOR UPDATE"
	}
	if err = tx.QueryRowContext(ctx, stateQuery, a.CandidateID).Scan(&state); err != nil {
		return "", err
	}
	if state != store.CandidateProposed {
		return "", berr.New(berr.CodeApprovalStale, "Candidate is no longer open for review")
	}
	originalState := state
	if a.Decision == store.DecisionApproved {
		var duplicate, votes int
		err = tx.QueryRowContext(ctx, s.q("SELECT COUNT(DISTINCT reviewer_id), COUNT(CASE WHEN reviewer_id=? THEN 1 END) FROM approvals WHERE candidate_id=? AND decision='"+store.DecisionApproved+"' AND definition_hash=? AND policy_hash=? AND base_release_no=?"), a.ReviewerID, a.CandidateID, a.DefinitionHash, a.PolicyHash, a.BaseReleaseNo).Scan(&votes, &duplicate)
		if err != nil {
			return "", err
		}
		if duplicate > 0 {
			return "", berr.New(berr.CodeValidationFailed, "Reviewer has already approved this candidate version")
		}
		if votes+1 >= max(1, required) {
			state = store.CandidateApproved
		}
	} else {
		state = store.CandidateRejected
	}
	now := s.timeArg(time.Now())
	_, err = tx.ExecContext(ctx, s.q("INSERT INTO approvals(id,candidate_id,api_id,environment,definition_hash,policy_hash,base_release_no,reviewer_id,decision,comment,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)"), a.ID, a.CandidateID, a.APIID, a.Environment, a.DefinitionHash, a.PolicyHash, a.BaseReleaseNo, a.ReviewerID, a.Decision, a.Comment, now)
	if err != nil {
		return "", err
	}
	res, err := tx.ExecContext(ctx, s.q("UPDATE candidates SET state=?,updated_at=? WHERE id=? AND state=?"), state, now, a.CandidateID, originalState)
	if err != nil {
		return "", err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return "", berr.New(berr.CodeApprovalStale, "Candidate is no longer open for review")
	}
	action := store.AuditCandidateReviewed(state)
	details := map[string]any{"approvalId": a.ID, "candidateId": a.CandidateID, "decision": a.Decision, "definitionHash": a.DefinitionHash, "policyHash": a.PolicyHash, "comment": a.Comment}
	if err = tx.queueAuditChange(a.ReviewerID, action, "approval", a.ID, "Candidate review recorded", details); err != nil {
		return "", err
	}
	if err = tx.commit(ctx); err != nil {
		return "", err
	}
	s.bumpEvent(ctx, store.DomainEvent{Type: action, APIID: a.APIID, Environment: a.Environment, Payload: details})
	return state, nil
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
