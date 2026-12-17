package sqlstore

import (
	"context"
	"database/sql"
	"errors"
	"time"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/store"
)

func (s *Store) LastBindingActivity(ctx context.Context, env string) (map[string]time.Time, error) {
	rows, err := s.ro().QueryContext(ctx, s.q("SELECT binding_id,MAX(created_at) FROM invocations WHERE environment=? AND binding_id IS NOT NULL AND outcome='"+store.OutcomeAllow+"' AND "+sqlExcludeSmokeChannels+" GROUP BY binding_id"), env)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]time.Time{}
	for rows.Next() {
		var id string
		var at flexTime
		if err := rows.Scan(&id, &at); err != nil {
			return nil, err
		}
		out[id] = at.T
	}
	return out, rows.Err()
}

func (s *Store) LatestGrantReviews(ctx context.Context, env string) (map[string]store.GrantReview, error) {
	q := `SELECT id,binding_id,fingerprint,actor,decision,note,created_at FROM
 (SELECT r.*,ROW_NUMBER() OVER(PARTITION BY binding_id ORDER BY r.created_at DESC,r.id DESC) AS n
 FROM grant_reviews r JOIN access_bindings b ON b.id=r.binding_id WHERE b.environment=?) t WHERE n=1`
	rows, err := s.ro().QueryContext(ctx, s.q(q), env)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]store.GrantReview{}
	for rows.Next() {
		var r store.GrantReview
		var at flexTime
		if err := rows.Scan(&r.ID, &r.BindingID, &r.Fingerprint, &r.Actor, &r.Decision, &r.Note, &at); err != nil {
			return nil, err
		}
		r.CreatedAt = at.T
		out[r.BindingID] = r
	}
	return out, rows.Err()
}

func (s *Store) insertGrantNotice(ctx context.Context, db sqlWriter, n store.GrantNotice) (bool, error) {
	res, err := db.ExecContext(ctx, s.q("INSERT INTO grant_notices(id,binding_id,consumer_id,api_id,environment,message,actor,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING"), n.ID, n.BindingID, n.ConsumerID, n.APIID, n.Environment, n.Message, n.Actor, s.timeArg(time.Now()))
	if err != nil {
		return false, err
	}
	k, err := res.RowsAffected()
	return k > 0, err
}

func (s *Store) CreateGrantNotice(ctx context.Context, n store.GrantNotice) (bool, error) {
	return s.insertGrantNotice(ctx, s.db, n)
}
func (s *Store) GrantNotices(ctx context.Context, consumerID, env string) ([]store.GrantNotice, error) {
	return queryAll(ctx, s.ro(), s.q("SELECT id,binding_id,consumer_id,api_id,environment,message,actor,created_at FROM grant_notices WHERE consumer_id=? AND environment=? ORDER BY created_at DESC LIMIT 100"), func(r rowScanner) (store.GrantNotice, error) {
		var n store.GrantNotice
		var at flexTime
		err := r.Scan(&n.ID, &n.BindingID, &n.ConsumerID, &n.APIID, &n.Environment, &n.Message, &n.Actor, &at)
		n.CreatedAt = at.T
		return n, err
	}, consumerID, env)
}

func (s *Store) SaveGrantReviews(ctx context.Context, reviews []store.GrantReview, notices []store.GrantNotice) error {
	tx, err := s.beginAuditTx(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	changed := []store.AccessBindingRecord{}
	for _, r := range reviews {
		q := "SELECT " + s.bindCols() + " FROM access_bindings WHERE id=?"
		if s.dialect.IsPG() {
			q += " FOR UPDATE"
		}
		b, err := scanBinding(tx.QueryRowContext(ctx, s.q(q), r.BindingID))
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err != nil || !b.ActiveAt(time.Now()) {
			return berr.New(berr.CodeApprovalStale, "Grant is no longer active: "+r.BindingID)
		}
		var version int
		if err := tx.QueryRowContext(ctx, s.q("SELECT COALESCE(MAX(release_no),0) FROM releases WHERE api_id=? AND environment=?"), b.APIID, b.Environment).Scan(&version); err != nil {
			return err
		}
		if r.Fingerprint != store.GrantFingerprint(b, version) {
			return berr.New(berr.CodeApprovalStale, "Grant or release changed. Refresh the review: "+b.ID)
		}
		now := s.timeArg(time.Now())
		if _, err := tx.ExecContext(ctx, s.q("INSERT INTO grant_reviews(id,binding_id,fingerprint,actor,decision,note,created_at) VALUES(?,?,?,?,?,?,?)"), r.ID, b.ID, r.Fingerprint, r.Actor, r.Decision, r.Note, now); err != nil {
			return err
		}
		if err := s.auditChange(ctx, tx, r.Actor, store.AuditGrantReviewed, "grant_review", r.ID, "Grant review recorded", map[string]any{"bindingId": r.BindingID, "decision": r.Decision, "note": r.Note, "fingerprint": r.Fingerprint}); err != nil {
			return err
		}
		if r.Decision == store.GrantRevoke {
			if _, err := tx.ExecContext(ctx, s.q("UPDATE access_bindings SET revoked_at=? WHERE id=?"), now, b.ID); err != nil {
				return err
			}
			if err := s.auditChange(ctx, tx, r.Actor, store.AuditBindingRevoked, "binding", b.ID, "Access binding revoked", map[string]any{"reviewId": r.ID}); err != nil {
				return err
			}
			changed = append(changed, b)
		}
	}
	for _, n := range notices {
		if _, err := s.insertGrantNotice(ctx, tx, n); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	for _, b := range changed {
		s.bump(ctx, "binding.revoked", b.APIID, b.ConsumerID, b.Environment)
	}
	return nil
}
