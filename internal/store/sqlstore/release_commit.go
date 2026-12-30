package sqlstore

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// Both individual activations and batches use the same publication transaction.
func (s *Store) ActivateCandidates(ctx context.Context, candidates []store.CandidateRecord, actor, batchID string) error {
	tx, err := s.beginAuditTx(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := s.checkToolNameConflicts(ctx, tx, candidates); err != nil {
		return err
	}
	var events []store.DomainEvent
	for _, c := range candidates {
		no := c.BaseReleaseNo + 1
		existing, err := scanRelease(tx.QueryRowContext(ctx, s.q("SELECT "+s.releaseCols()+" FROM releases WHERE api_id=? AND environment=? AND release_no=?"), c.APIID, c.Environment, no))
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		published := err == nil
		if published && (existing.CandidateID != c.ID || existing.DefinitionHash != c.DefinitionHash) {
			return berr.New(berr.CodeApprovalStale, "Another candidate already owns this release")
		}
		if published {
			var state string
			if err := tx.QueryRowContext(ctx, s.q("SELECT state FROM candidates WHERE id=?"), c.ID).Scan(&state); err != nil {
				return err
			}
			if state == store.CandidateActivated {
				continue
			}
		}
		expectedBase := c.BaseReleaseNo
		if published {
			expectedBase = no
		} // Complete a partial activation from an earlier installation.
		res, err := tx.ExecContext(ctx, s.q("UPDATE candidates SET state='"+store.CandidateActivated+"',updated_at=? WHERE id=? AND state='"+store.CandidateApproved+"' AND definition_hash=? AND risk_json="+s.jsonCast("?")+" AND ?=(SELECT COALESCE(MAX(release_no),0) FROM releases WHERE api_id=? AND environment=?)"), s.timeArg(time.Now()), c.ID, c.DefinitionHash, string(c.RiskJSON), expectedBase, c.APIID, c.Environment)
		if err != nil {
			return err
		}
		matched, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if matched != 1 {
			return berr.New(berr.CodeApprovalStale, "Candidate changed before activation: "+c.APIID)
		}
		rel := store.ReleaseRecord{APIID: c.APIID, Environment: c.Environment, ReleaseNo: no, CandidateID: c.ID, DefinitionJSON: c.DefinitionJSON, DefinitionHash: c.DefinitionHash, CreatedBy: actor}
		if !published {
			if err := s.insertRelease(ctx, tx.rawTx(), rel); err != nil {
				return err
			}
		}
		details := map[string]any{"candidateId": c.ID, "definitionHash": c.DefinitionHash, "policyHash": c.PolicyHash, "releaseNo": no}
		if batchID != "" {
			details["batchId"] = batchID
		}
		if err := s.finishRelease(ctx, tx, rel, store.AuditReleaseActivated, "Release activated", details); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, s.q("DELETE FROM edit_locks WHERE api_id=?"), c.APIID); err != nil {
			return err
		}
		events = append(events, store.DomainEvent{Type: "release.activated", APIID: c.APIID, Environment: c.Environment, Payload: details})
	}
	if err := tx.commit(ctx); err != nil {
		return err
	}
	for _, event := range events {
		s.bumpEvent(ctx, event)
	}
	return nil
}

// checkToolNameConflicts rejects activating an API whose MCP tool name (or API ID)
// collides with a tool name or API ID already serving the same environment.
// ToolName is derived deterministically from apiID (MCPToolName), and the catalog
// indexes routes under both names, so checking both covers every MCP lookup key.
func (s *Store) checkToolNameConflicts(ctx context.Context, tx *auditTx, candidates []store.CandidateRecord) error {
	if len(candidates) == 0 {
		return nil
	}
	// Serialize concurrent activations on PostgreSQL so two APIs with colliding
	// normalized tool names cannot both pass the check in separate transactions.
	// SQLite serializes writers via its database-level write lock.
	if s.dialect.IsPG() {
		if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(84021903)`); err != nil {
			return err
		}
	}
	collisionErr := func(env, name, otherAPI string) error {
		return berr.New(berr.CodeCompatibilityBlocked, fmt.Sprintf("MCP tool name %q in environment %s collides with %s; rename the API ID to avoid ambiguity", name, env, otherAPI), map[string]any{"field": "apiId", "toolName": name, "conflictingApiId": otherAPI, "environment": env})
	}
	// 1. Collisions within this activation batch.
	batchSeen := map[string]map[string]string{} // env -> name -> owner apiID
	for _, c := range candidates {
		env := environment.Default(c.Environment)
		if batchSeen[env] == nil {
			batchSeen[env] = map[string]string{}
		}
		for _, name := range []string{text.MCPToolName(c.APIID), c.APIID} {
			if prev, ok := batchSeen[env][name]; ok && prev != c.APIID {
				return collisionErr(env, name, fmt.Sprintf("candidate %s in the same batch", prev))
			}
			batchSeen[env][name] = c.APIID
		}
	}
	// 2. Collisions against already active APIs in each environment (excluding
	// the API being re-versioned itself).
	existingByEnv := map[string][]string{}
	for _, c := range candidates {
		env := environment.Default(c.Environment)
		if _, ok := existingByEnv[env]; ok {
			continue
		}
		rows, err := tx.raw.QueryContext(ctx, s.q(`
			SELECT DISTINCT r.api_id FROM releases r
			WHERE r.environment = ? AND r.release_no = (SELECT MAX(r2.release_no) FROM releases r2 WHERE r2.api_id = r.api_id AND r2.environment = r.environment)`), env)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				_ = rows.Close()
				return err
			}
			existingByEnv[env] = append(existingByEnv[env], id)
		}
		_ = rows.Close()
	}
	for _, c := range candidates {
		env := environment.Default(c.Environment)
		incoming := map[string]bool{text.MCPToolName(c.APIID): true, c.APIID: true}
		for _, other := range existingByEnv[env] {
			if other == c.APIID {
				continue
			}
			for _, k := range []string{text.MCPToolName(other), other} {
				if incoming[k] {
					return collisionErr(env, k, fmt.Sprintf("active API %q", other))
				}
			}
		}
	}
	return nil
}

func (s *Store) finishRelease(ctx context.Context, tx *auditTx, rel store.ReleaseRecord, action, summary string, details map[string]any) error {
	if _, err := tx.ExecContext(ctx, s.q("UPDATE apis SET active_release_no=?, updated_at=? WHERE id=?"), rel.ReleaseNo, s.timeArg(time.Now()), rel.APIID); err != nil {
		return err
	}
	return tx.queueAuditChange(rel.CreatedBy, action, "release", store.ReleaseRef(rel.APIID, rel.Environment, rel.ReleaseNo), summary, details)
}

func (s *Store) CommitRollback(ctx context.Context, rel store.ReleaseRecord, target int) error {
	tx, err := s.beginAuditTx(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var latest int
	if err = tx.QueryRowContext(ctx, s.q("SELECT COALESCE(MAX(release_no),0) FROM releases WHERE api_id=? AND environment=?"), rel.APIID, rel.Environment).Scan(&latest); err != nil {
		return err
	}
	if latest+1 != rel.ReleaseNo {
		return berr.New(berr.CodeApprovalStale, "The active release changed before rollback")
	}
	if err = s.insertRelease(ctx, tx.rawTx(), rel); err != nil {
		return err
	}
	details := map[string]any{"targetVersion": target, "newReleaseNo": rel.ReleaseNo, "releaseNo": rel.ReleaseNo, "candidateId": rel.CandidateID}
	if err = s.finishRelease(ctx, tx, rel, store.AuditReleaseRolledBack, "Release rolled back", details); err != nil {
		return err
	}
	if err = tx.commit(ctx); err != nil {
		return err
	}
	s.bumpEvent(ctx, store.DomainEvent{Type: "release.rolled_back", APIID: rel.APIID, Environment: rel.Environment, Payload: details})
	return nil
}
