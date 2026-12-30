package sqlstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func (s *Store) UpsertBinding(ctx context.Context, b store.AccessBindingRecord) error {
	tx, err := s.beginAuditTx(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	id, err := s.writeBinding(ctx, tx.rawTx(), b)
	if err != nil {
		return err
	}
	if err = tx.queueAuditChange(b.ApprovedBy, "binding.upserted", "binding", id, "Access binding saved", map[string]any{"consumerId": b.ConsumerID, "apiId": b.APIID, "environment": environment.Default(b.Environment), "allowedFields": b.AllowedFields, "rateLimitPerMin": b.RateLimitPerMin, "dailyRequestQuota": b.DailyRequestQuota, "monthlyRequestQuota": b.MonthlyRequestQuota, "maxRowsPerRequest": b.MaxRowsPerRequest, "dailyRowBudget": b.DailyRowBudget, "monthlyRowBudget": b.MonthlyRowBudget, "dailyByteBudget": b.DailyByteBudget}); err != nil {
		return err
	}
	if err = tx.commit(ctx); err != nil {
		return err
	}
	s.bump(ctx, "binding.upserted", b.APIID, b.ConsumerID, environment.Default(b.Environment))
	return nil
}

func (s *Store) writeBinding(ctx context.Context, tx *sql.Tx, b store.AccessBindingRecord) (string, error) {
	env, rate := environment.Default(b.Environment), b.RateLimitPerMin
	if rate <= 0 {
		rate = store.DefaultBindingRateLimitPerMin
	}
	fieldsJSON, err := marshalSlice(b.AllowedFields)
	if err != nil {
		return "", err
	}
	var id string
	err = tx.QueryRowContext(ctx, s.q(`
		INSERT INTO access_bindings (id, consumer_id, api_id, environment, allowed_fields_json, rate_limit_per_min,
			daily_request_quota, monthly_request_quota, max_rows_per_request, daily_row_budget, monthly_row_budget, daily_byte_budget,
			approved_by, revoked_at, expires_at, created_at)
		VALUES (?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(consumer_id, api_id, environment) DO UPDATE SET allowed_fields_json=excluded.allowed_fields_json,
			rate_limit_per_min=excluded.rate_limit_per_min, daily_request_quota=excluded.daily_request_quota,
			monthly_request_quota=excluded.monthly_request_quota, max_rows_per_request=excluded.max_rows_per_request,
			daily_row_budget=excluded.daily_row_budget, monthly_row_budget=excluded.monthly_row_budget,
			daily_byte_budget=excluded.daily_byte_budget, approved_by=excluded.approved_by,
			revoked_at=excluded.revoked_at, expires_at=excluded.expires_at RETURNING id
	`), b.ID, b.ConsumerID, b.APIID, env, fieldsJSON, rate, b.DailyRequestQuota, b.MonthlyRequestQuota, b.MaxRowsPerRequest,
		b.DailyRowBudget, b.MonthlyRowBudget, b.DailyByteBudget, b.ApprovedBy, s.nullTimeArg(b.RevokedAt), s.nullTimeArg(b.ExpiresAt), s.timeArg(time.Now().UTC())).Scan(&id)
	return id, err
}
func (s *Store) bindCols() string {
	return `id, consumer_id, api_id, environment, ` + s.textCast("allowed_fields_json") + `, rate_limit_per_min, daily_request_quota, monthly_request_quota, max_rows_per_request, daily_row_budget, monthly_row_budget, daily_byte_budget, approved_by, revoked_at, expires_at, created_at`
}
func scanBinding(r rowScanner) (store.AccessBindingRecord, error) {
	var b store.AccessBindingRecord
	var fieldsStr string
	var rev, exp, cAt flexTime
	err := r.Scan(&b.ID, &b.ConsumerID, &b.APIID, &b.Environment, &fieldsStr, &b.RateLimitPerMin,
		&b.DailyRequestQuota, &b.MonthlyRequestQuota, &b.MaxRowsPerRequest, &b.DailyRowBudget, &b.MonthlyRowBudget, &b.DailyByteBudget,
		&b.ApprovedBy, &rev, &exp, &cAt)
	_ = json.Unmarshal([]byte(fieldsStr), &b.AllowedFields)
	b.RevokedAt, b.ExpiresAt, b.CreatedAt = rev.Ptr(), exp.Ptr(), cAt.T
	return b, err
}
func (s *Store) GetBinding(ctx context.Context, consumerID, apiID, env string) (*store.AccessBindingRecord, error) {
	return queryOne(ctx, s.ro(), s.q(`SELECT `+s.bindCols()+` FROM access_bindings WHERE consumer_id = ? AND api_id = ? AND environment = ? AND revoked_at IS NULL`), scanBinding, consumerID, apiID, environment.Default(env))
}
func (s *Store) ListBindings(ctx context.Context, filter store.BindingFilter) ([]store.AccessBindingRecord, error) {
	var clauses []string
	var args []any
	filter.Environment = environment.Normalize(filter.Environment)
	for _, kv := range []struct{ col, val string }{{"consumer_id = ?", filter.ConsumerID}, {"api_id = ?", filter.APIID}, {"environment = ?", filter.Environment}} {
		if kv.val != "" {
			clauses, args = append(clauses, kv.col), append(args, kv.val)
		}
	}
	q := `SELECT ` + s.bindCols() + ` FROM access_bindings`
	if len(clauses) > 0 {
		q += " WHERE " + strings.Join(clauses, " AND ")
	}
	return queryAll(ctx, s.ro(), s.q(q+" ORDER BY created_at ASC"), scanBinding, args...)
}

func (s *Store) accessReqCols() string {
	return `id, consumer_id, api_id, environment, ` + s.textCast("requested_fields_json") + `, rate_limit_per_min, reason, state, requested_by, reviewed_by, review_comment, binding_id, created_at, updated_at, reviewed_at, requested_expires_at`
}
func scanAccessReq(r rowScanner) (store.AccessRequestRecord, error) {
	var ar store.AccessRequestRecord
	var fieldsStr string
	var revBy, revComment, bindID sql.NullString
	var cAt, uAt, rAt, expiry flexTime
	err := r.Scan(&ar.ID, &ar.ConsumerID, &ar.APIID, &ar.Environment, &fieldsStr, &ar.RateLimitPerMin, &ar.Reason, &ar.State, &ar.RequestedBy, &revBy, &revComment, &bindID, &cAt, &uAt, &rAt, &expiry)
	_ = json.Unmarshal([]byte(fieldsStr), &ar.RequestedFields)
	ar.ReviewedBy, ar.ReviewComment, ar.BindingID, ar.CreatedAt, ar.UpdatedAt, ar.ReviewedAt = revBy.String, revComment.String, bindID.String, cAt.T, uAt.T, rAt.Ptr()
	ar.RequestedExpiresAt = expiry.Ptr()
	return ar, err
}
func (s *Store) CreateAccessRequest(ctx context.Context, ar store.AccessRequestRecord) error {
	env, rate, state := environment.Default(ar.Environment), ar.RateLimitPerMin, defStr(ar.State, store.AccessRequestPending)
	if rate <= 0 {
		rate = store.DefaultBindingRateLimitPerMin
	}
	fieldsJSON, err := marshalSlice(ar.RequestedFields)
	if err != nil {
		return err
	}
	now := s.timeArg(time.Now().UTC())
	err = s.execBump(ctx, "access_request.created", ar.APIID, ar.ConsumerID, env, `
		INSERT INTO access_requests (id, consumer_id, api_id, environment, requested_fields_json, rate_limit_per_min, reason, state, requested_by, created_at, updated_at, binding_id, requested_expires_at)
		VALUES (?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?, ?, ?, ?, ?, ?)
	`, ar.ID, ar.ConsumerID, ar.APIID, env, fieldsJSON, rate, ar.Reason, state, ar.RequestedBy, now, now, nullStr(ar.BindingID), s.nullTimeArg(ar.RequestedExpiresAt))
	// Migration 0012 adds the partial unique index idx_access_pending_renewal;
	// SQLite reports it by column, PostgreSQL by index name.
	if err != nil && ar.BindingID != "" && (strings.Contains(err.Error(), "idx_access_pending_renewal") || strings.Contains(err.Error(), "access_requests.binding_id")) {
		return store.ErrRenewalPending
	}
	return err
}

func (s *Store) GetAccessRequest(ctx context.Context, id string) (*store.AccessRequestRecord, error) {
	return queryOne(ctx, s.db, s.q(`SELECT `+s.accessReqCols()+` FROM access_requests WHERE id = ?`), scanAccessReq, id)
}
func (s *Store) ListAccessRequests(ctx context.Context, state string) ([]store.AccessRequestRecord, error) {
	q, args := `SELECT `+s.accessReqCols()+` FROM access_requests`, []any(nil)
	if st := strings.TrimSpace(state); st != "" {
		q, args = q+` WHERE state = ?`, append(args, st)
	}
	return queryAll(ctx, s.db, s.q(q+` ORDER BY created_at DESC`), scanAccessReq, args...)
}

// DecideAccessRequest records exactly one decision together with its effective grant.
func (s *Store) DecideAccessRequest(ctx context.Context, id, state, reviewer, comment string) (*store.AccessRequestRecord, *store.AccessBindingRecord, error) {
	tx, err := s.beginAuditTx(ctx)
	if err != nil {
		return nil, nil, err
	}
	defer tx.Rollback()
	req, err := scanAccessReq(tx.QueryRowContext(ctx, s.q("SELECT "+s.accessReqCols()+" FROM access_requests WHERE id=?"), id))
	if err != nil {
		return nil, nil, err
	}
	changed := req.State == store.AccessRequestPending
	if !changed && (req.State != state || req.ReviewedBy != reviewer || req.ReviewComment != comment) {
		return nil, nil, berr.New(berr.CodeApprovalStale, "The access request already has a different decision")
	}
	now := time.Now().UTC()
	if changed {
		if state == store.AccessRequestApproved {
			if req.RequestedExpiresAt != nil {
				if !req.RequestedExpiresAt.After(now) {
					return nil, nil, berr.New(berr.CodeApprovalStale, "The requested expiry has passed")
				}
				exp := s.timeArg(*req.RequestedExpiresAt)
				res, err := tx.ExecContext(ctx, s.q("UPDATE access_bindings SET expires_at=?,approved_by=? WHERE id=? AND consumer_id=? AND api_id=? AND environment=? AND revoked_at IS NULL AND expires_at<?"), exp, reviewer, req.BindingID, req.ConsumerID, req.APIID, req.Environment, exp)
				if err != nil {
					return nil, nil, err
				}
				n, err := res.RowsAffected()
				if err != nil {
					return nil, nil, err
				}
				if n != 1 {
					return nil, nil, berr.New(berr.CodeApprovalStale, "The renewal or binding changed")
				}
			} else {
				req.BindingID, err = s.writeBinding(ctx, tx.rawTx(), store.AccessBindingRecord{ID: ids.New("bind_", 16), ConsumerID: req.ConsumerID, APIID: req.APIID, Environment: req.Environment, AllowedFields: req.RequestedFields, RateLimitPerMin: req.RateLimitPerMin, ApprovedBy: reviewer})
				if err != nil {
					return nil, nil, err
				}
			}
		}
		res, err := tx.ExecContext(ctx, s.q("UPDATE access_requests SET state=?,reviewed_by=?,review_comment=?,binding_id=?,reviewed_at=?,updated_at=? WHERE id=? AND state='"+store.AccessRequestPending+"'"), state, reviewer, comment, nullStr(req.BindingID), s.timeArg(now), s.timeArg(now), id)
		if err != nil {
			return nil, nil, err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return nil, nil, err
		}
		if n != 1 {
			return nil, nil, berr.New(berr.CodeApprovalStale, "Another reviewer already decided this request")
		}
		req.State, req.ReviewedBy, req.ReviewComment, req.UpdatedAt, req.ReviewedAt = state, reviewer, comment, now, &now
		if err = tx.queueAuditChange(reviewer, store.AuditAccessRequestDecided(state), "access_request", id, "Consumer access decision", map[string]any{"bindingId": req.BindingID, "consumerId": req.ConsumerID, "apiId": req.APIID, "environment": req.Environment, "comment": comment}); err != nil {
			return nil, nil, err
		}
	}
	var binding *store.AccessBindingRecord
	if state == store.AccessRequestApproved {
		b, err := scanBinding(tx.QueryRowContext(ctx, s.q("SELECT "+s.bindCols()+" FROM access_bindings WHERE id=?"), req.BindingID))
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, nil, err
		}
		if err == nil {
			binding = &b
		}
	}
	if err = tx.commit(ctx); err != nil {
		return nil, nil, err
	}
	if changed {
		if state == store.AccessRequestApproved {
			s.bump(ctx, "binding.upserted", req.APIID, req.ConsumerID, req.Environment)
		}
		s.bumpEvent(ctx, store.DomainEvent{Type: "access_request." + strings.ToLower(state), APIID: req.APIID, ConsumerID: req.ConsumerID, Environment: req.Environment, Payload: map[string]any{"requestId": id, "state": state, "bindingId": req.BindingID}})
	}
	return &req, binding, nil
}
