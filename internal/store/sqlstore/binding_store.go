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

func (s *Store) UpsertBinding(ctx context.Context, b store.AccessBindingRecord) error {
	env, rate := environment.Default(b.Environment), b.RateLimitPerMin
	if rate <= 0 {
		rate = 120
	}
	fieldsJSON, err := marshalSlice(b.AllowedFields)
	if err != nil {
		return err
	}
	return s.execBump(ctx, "binding.upserted", b.APIID, b.ConsumerID, env, `
		INSERT INTO access_bindings (id, consumer_id, api_id, environment, allowed_fields_json, rate_limit_per_min, approved_by, revoked_at, expires_at, created_at)
		VALUES (?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?, ?, ?)
		ON CONFLICT(consumer_id, api_id, environment) DO UPDATE SET allowed_fields_json=excluded.allowed_fields_json,
			rate_limit_per_min=excluded.rate_limit_per_min, approved_by=excluded.approved_by, revoked_at=excluded.revoked_at, expires_at=excluded.expires_at
	`, b.ID, b.ConsumerID, b.APIID, env, fieldsJSON, rate, b.ApprovedBy, s.nullTimeArg(b.RevokedAt), s.nullTimeArg(b.ExpiresAt), s.timeArg(time.Now().UTC()))
}
func (s *Store) bindCols() string {
	return `id, consumer_id, api_id, environment, ` + s.textCast("allowed_fields_json") + `, rate_limit_per_min, approved_by, revoked_at, expires_at, created_at`
}
func scanBinding(r rowScanner) (store.AccessBindingRecord, error) {
	var b store.AccessBindingRecord
	var fieldsStr string
	var rev, exp, cAt flexTime
	err := r.Scan(&b.ID, &b.ConsumerID, &b.APIID, &b.Environment, &fieldsStr, &b.RateLimitPerMin, &b.ApprovedBy, &rev, &exp, &cAt)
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
	return `id, consumer_id, api_id, environment, ` + s.textCast("requested_fields_json") + `, rate_limit_per_min, reason, state, requested_by, reviewed_by, review_comment, binding_id, created_at, updated_at, reviewed_at`
}
func scanAccessReq(r rowScanner) (store.AccessRequestRecord, error) {
	var ar store.AccessRequestRecord
	var fieldsStr string
	var revBy, revComment, bindID sql.NullString
	var cAt, uAt, rAt flexTime
	err := r.Scan(&ar.ID, &ar.ConsumerID, &ar.APIID, &ar.Environment, &fieldsStr, &ar.RateLimitPerMin, &ar.Reason, &ar.State, &ar.RequestedBy, &revBy, &revComment, &bindID, &cAt, &uAt, &rAt)
	_ = json.Unmarshal([]byte(fieldsStr), &ar.RequestedFields)
	ar.ReviewedBy, ar.ReviewComment, ar.BindingID, ar.CreatedAt, ar.UpdatedAt, ar.ReviewedAt = revBy.String, revComment.String, bindID.String, cAt.T, uAt.T, rAt.Ptr()
	return ar, err
}
func (s *Store) CreateAccessRequest(ctx context.Context, ar store.AccessRequestRecord) error {
	env, rate, state := environment.Default(ar.Environment), ar.RateLimitPerMin, defStr(ar.State, "PENDING")
	if rate <= 0 {
		rate = 120
	}
	fieldsJSON, err := marshalSlice(ar.RequestedFields)
	if err != nil {
		return err
	}
	now := s.timeArg(time.Now().UTC())
	return s.execBump(ctx, "access_request.created", ar.APIID, ar.ConsumerID, env, `
		INSERT INTO access_requests (id, consumer_id, api_id, environment, requested_fields_json, rate_limit_per_min, reason, state, requested_by, created_at, updated_at)
		VALUES (?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?, ?, ?, ?)
	`, ar.ID, ar.ConsumerID, ar.APIID, env, fieldsJSON, rate, ar.Reason, state, ar.RequestedBy, now, now)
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
func (s *Store) ReviewAccessRequest(ctx context.Context, id, state, reviewerID, comment, bindingID string) error {
	now := s.timeArg(time.Now().UTC())
	return s.execBump(ctx, "access_request.reviewed", "", "", "",
		`UPDATE access_requests SET state = ?, reviewed_by = ?, review_comment = ?, binding_id = ?, reviewed_at = ?, updated_at = ? WHERE id = ?`,
		state, reviewerID, comment, nullStr(bindingID), now, now, id)
}
