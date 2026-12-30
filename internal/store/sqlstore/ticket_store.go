package sqlstore

import (
	"context"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func (s *Store) CreateWriteTicket(ctx context.Context, t store.WriteTicketRecord) error {
	_, err := s.db.ExecContext(ctx, s.q(`INSERT INTO write_tickets (id, api_id, environment, max_estimated_rows, requested_by, approved_by, reason, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`),
		t.ID, t.APIID, environment.Default(t.Environment), t.MaxEstimatedRows, t.RequestedBy, t.ApprovedBy, t.Reason, s.nullTimeArg(t.ExpiresAt), s.timeArg(time.Now().UTC()))
	return err
}
func scanWriteTicket(r rowScanner) (store.WriteTicketRecord, error) {
	var t store.WriteTicketRecord
	var exp, cons, cAt flexTime
	err := r.Scan(&t.ID, &t.APIID, &t.Environment, &t.MaxEstimatedRows, &t.RequestedBy, &t.ApprovedBy, &t.Reason, &exp, &cons, &cAt)
	t.ExpiresAt, t.ConsumedAt, t.CreatedAt = exp.Ptr(), cons.Ptr(), cAt.T
	return t, err
}

func (s *Store) GetWriteTicket(ctx context.Context, id string) (*store.WriteTicketRecord, error) {
	return queryOne(ctx, s.db, s.q(`SELECT id, api_id, environment, max_estimated_rows, requested_by, approved_by, reason, expires_at, consumed_at, created_at FROM write_tickets WHERE id = ?`), scanWriteTicket, id)
}

func (s *Store) ListWriteTickets(ctx context.Context, filter store.WriteTicketFilter) ([]store.WriteTicketRecord, error) {
	q := `SELECT id, api_id, environment, max_estimated_rows, requested_by, approved_by, reason, expires_at, consumed_at, created_at FROM write_tickets`
	var conds []string
	var args []any
	if v := strings.TrimSpace(filter.APIID); v != "" {
		conds = append(conds, "api_id = ?")
		args = append(args, v)
	}
	if v := environment.Normalize(filter.Environment); v != "" {
		conds = append(conds, "environment = ?")
		args = append(args, v)
	}
	now := s.timeArg(time.Now().UTC())
	switch strings.ToLower(strings.TrimSpace(filter.State)) {
	case "pending":
		conds = append(conds, "approved_by = ''")
	case "approved":
		conds = append(conds, "approved_by <> '' AND consumed_at IS NULL AND (expires_at IS NULL OR expires_at > ?)")
		args = append(args, now)
	case "consumed":
		conds = append(conds, "consumed_at IS NOT NULL")
	case "expired":
		conds = append(conds, "consumed_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?")
		args = append(args, now)
	}
	if len(conds) > 0 {
		q += " WHERE " + strings.Join(conds, " AND ")
	}
	return queryAll(ctx, s.db, s.q(q+` ORDER BY created_at DESC`), scanWriteTicket, args...)
}

// ApproveWriteTicket approves a pending ticket for the given approver. Unless
// allowSelfApproval is set, the separation-of-duties guard is part of the
// UPDATE predicate so a concurrent approval cannot bypass it.
func (s *Store) ApproveWriteTicket(ctx context.Context, id, approverID string, expiresAt time.Time, allowSelfApproval bool) error {
	now := s.timeArg(time.Now().UTC())
	q := `UPDATE write_tickets SET approved_by = ?, expires_at = ? WHERE id = ? AND approved_by = '' AND consumed_at IS NULL`
	args := []any{approverID, s.timeArg(expiresAt), id}
	if !allowSelfApproval {
		q += ` AND requested_by <> ?`
		args = append(args, approverID)
	}
	q += ` AND (expires_at IS NULL OR expires_at > ?)`
	args = append(args, now)
	res, err := s.db.ExecContext(ctx, s.q(q), args...)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 1 {
		if t, err := s.GetWriteTicket(ctx, id); err == nil && t != nil {
			s.bumpEvent(ctx, store.DomainEvent{
				Type:        "write_ticket.approved",
				APIID:       t.APIID,
				Environment: t.Environment,
				Payload: map[string]any{
					"ticketId":         t.ID,
					"apiId":            t.APIID,
					"environment":      t.Environment,
					"requestedBy":      t.RequestedBy,
					"approvedBy":       t.ApprovedBy,
					"maxEstimatedRows": t.MaxEstimatedRows,
					"reason":           t.Reason,
				},
			})
		}
		return nil
	}
	t, err := s.GetWriteTicket(ctx, id)
	if err != nil {
		return err
	}
	if t == nil {
		return berr.New(berr.CodeNotFound, "Write approval ticket not found")
	}
	switch {
	case !allowSelfApproval && t.RequestedBy == approverID:
		return berr.New(berr.CodeForbidden, "Separation of duties: the requester cannot approve their own write ticket")
	case t.ApprovedBy != "":
		return berr.New(berr.CodeForbidden, "Write approval ticket has already been approved")
	case t.ConsumedAt != nil:
		return berr.New(berr.CodeForbidden, "Write approval ticket has already been consumed")
	case t.ExpiresAt != nil && !t.ExpiresAt.After(time.Now().UTC()):
		return berr.New(berr.CodeForbidden, "Write approval ticket has expired")
	default:
		return berr.New(berr.CodeForbidden, "Write approval ticket cannot be approved")
	}
}
func (s *Store) RevokeWriteTicket(ctx context.Context, id string) error {
	now := s.timeArg(time.Now().UTC())
	res, err := s.db.ExecContext(ctx, s.q(`UPDATE write_tickets SET expires_at = ? WHERE id = ? AND consumed_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`), now, id, now)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 1 {
		return nil
	}
	t, err := s.GetWriteTicket(ctx, id)
	if err != nil {
		return err
	}
	if t == nil {
		return berr.New(berr.CodeNotFound, "Write approval ticket not found")
	}
	return berr.New(berr.CodeForbidden, "Write approval ticket is already consumed or expired")
}
func (s *Store) ConsumeWriteTicket(ctx context.Context, id string) error {
	now := s.timeArg(time.Now().UTC())
	res, err := s.db.ExecContext(ctx, s.q(`UPDATE write_tickets SET consumed_at = ? WHERE id = ? AND approved_by <> '' AND consumed_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`), now, id, now)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return berr.New(berr.CodeForbidden, "Write approval ticket is unapproved, invalid, expired, or already consumed")
	}
	return nil
}

// ReleaseWriteTicket returns a consumed ticket to unused state after a write
// definitively failed (and rolled back) without taking effect. It intentionally
// is not part of store.Store so only the SQL write executor's compensation path
// uses it; unknown-outcome writes keep their ticket consumed.
func (s *Store) ReleaseWriteTicket(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, s.q(`UPDATE write_tickets SET consumed_at = NULL WHERE id = ? AND consumed_at IS NOT NULL AND approved_by <> ''`), id)
	return err
}
