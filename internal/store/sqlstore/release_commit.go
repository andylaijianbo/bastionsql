package sqlstore

import (
	"context"
	"database/sql"
	"errors"
	"time"

	berr "github.com/andylaijianbo/bastionsql/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/internal/store"
)

// Both individual activations and batches use the same publication transaction.
func (s *Store) ActivateCandidates(ctx context.Context, candidates []store.CandidateRecord, actor, batchID string) error {
	tx, err := s.beginAuditTx(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback()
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
