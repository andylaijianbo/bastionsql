package sqlstore

import (
	"context"
	"encoding/json"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func (s *Store) CreateReleaseBatch(ctx context.Context, b store.ReleaseBatch, items []store.CandidateRecord) error {
	tx, err := s.beginAuditTx(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, s.q("INSERT INTO release_batches(id,name,creator,request_hash,created_at) VALUES(?,?,?,?,?)"), b.ID, b.Name, b.Creator, b.RequestHash, s.timeArg(time.Now())); err != nil {
		return err
	}
	for _, c := range items {
		if err = s.insertCandidate(ctx, tx, c); err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, s.q("INSERT INTO release_batch_items(batch_id,candidate_id) VALUES(?,?)"), b.ID, c.ID); err != nil {
			return err
		}
		details := map[string]any{"batchId": b.ID, "apiId": c.APIID, "environment": c.Environment, "definitionHash": c.DefinitionHash}
		if err = tx.queueAuditChange(c.ProposedBy, store.AuditCandidateProposed, "candidate", c.ID, "Batch release candidate proposed", details); err != nil {
			return err
		}
	}
	return tx.commit(ctx)
}

func (s *Store) ReleaseBatches(ctx context.Context, id string) ([]store.ReleaseBatch, error) {
	q := "SELECT b.id,b.name,b.creator,b.request_hash,b.created_at,c.id,c.api_id,c.state,c.base_release_no," + s.textCast("c.risk_json") + " FROM release_batches b JOIN release_batch_items i ON b.id=i.batch_id JOIN candidates c ON c.id=i.candidate_id"
	var args []any
	if id != "" {
		q += " WHERE b.id=?"
		args = append(args, id)
	}
	rows, err := s.db.QueryContext(ctx, s.q(q+" ORDER BY b.created_at DESC,b.id,c.api_id"), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	batches := []store.ReleaseBatch{}
	for rows.Next() {
		var b store.ReleaseBatch
		var item store.BatchItem
		var at flexTime
		var raw string
		if err = rows.Scan(&b.ID, &b.Name, &b.Creator, &b.RequestHash, &at, &item.CandidateID, &item.APIID, &item.State, &item.BaseReleaseNo, &raw); err != nil {
			return nil, err
		}
		item.RiskJSON = json.RawMessage(raw)
		if len(batches) == 0 || batches[len(batches)-1].ID != b.ID {
			b.CreatedAt = at.T
			batches = append(batches, b)
		}
		last := &batches[len(batches)-1]
		last.Items = append(last.Items, item)
	}
	return batches, rows.Err()
}
