package httpcontrol

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
	"github.com/go-chi/chi/v5"
)

const (
	defaultWriteTicketTTL = 24 * time.Hour
	minWriteTicketTTL     = 5 * time.Minute
	maxWriteTicketTTL     = 7 * 24 * time.Hour
)

func writeTicketTTL(seconds int) time.Duration {
	if seconds <= 0 {
		return defaultWriteTicketTTL
	}
	return min(max(time.Duration(seconds)*time.Second, minWriteTicketTTL), maxWriteTicketTTL)
}

func (h *Handler) requestWriteTicket(r *http.Request, actor *store.AccountRecord, req struct {
	APIID            string `json:"apiId"`
	Environment      string `json:"environment"`
	MaxEstimatedRows int    `json:"maxEstimatedRows"`
	Reason           string `json:"reason"`
	ExpiresInSeconds int    `json:"expiresInSeconds"`
}) (any, error) {
	apiID := strings.TrimSpace(req.APIID)
	if apiID == "" {
		return nil, berr.New(berr.CodeValidationFailed, "apiId is required")
	}
	env := environment.Default(req.Environment)
	if !environment.Valid(env) {
		return nil, berr.New(berr.CodeValidationFailed, "environment must be dev, test, or prod")
	}
	if req.MaxEstimatedRows <= 0 {
		return nil, berr.New(berr.CodeValidationFailed, "maxEstimatedRows must be greater than zero")
	}
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		return nil, berr.New(berr.CodeValidationFailed, "reason is required for a write approval request")
	}
	api, err := h.store.GetAPI(r.Context(), apiID)
	if err != nil {
		return nil, err
	}
	if api == nil {
		return nil, berr.New(berr.CodeNotFound, fmt.Sprintf("API %q not found", apiID))
	}
	expiresAt := time.Now().UTC().Add(writeTicketTTL(req.ExpiresInSeconds))
	rec := store.WriteTicketRecord{
		ID: ids.New(store.WriteTicketIDPrefix, 12), APIID: apiID, Environment: env,
		MaxEstimatedRows: req.MaxEstimatedRows, RequestedBy: actor.ID, Reason: reason, ExpiresAt: &expiresAt,
	}
	if err := h.store.CreateWriteTicket(r.Context(), rec); err != nil {
		return nil, err
	}
	if stored, err := h.store.GetWriteTicket(r.Context(), rec.ID); err == nil && stored != nil {
		rec = *stored
	}
	audit.Record(r.Context(), h.store, audit.Event{
		ActorID: actor.ID, Action: "write_ticket.requested", ResourceType: "write_ticket", ResourceID: rec.ID,
		Summary: fmt.Sprintf("Write approval requested for %s (%s, max %d rows): %s", apiID, env, rec.MaxEstimatedRows, reason),
	})
	return rec, nil
}

func (h *Handler) approveWriteTicket(r *http.Request, actor *store.AccountRecord, req struct {
	ExpiresInSeconds int `json:"expiresInSeconds"`
}) (any, error) {
	id := chi.URLParam(r, "id")
	expiresAt := time.Now().UTC().Add(writeTicketTTL(req.ExpiresInSeconds))
	if err := h.store.ApproveWriteTicket(r.Context(), id, actor.ID, expiresAt, h.gov.AllowSelfApproval()); err != nil {
		return nil, err
	}
	rec, err := h.store.GetWriteTicket(r.Context(), id)
	if err != nil {
		return nil, err
	}
	audit.Record(r.Context(), h.store, audit.Event{
		ActorID: actor.ID, Action: "write_ticket.approved", ResourceType: "write_ticket", ResourceID: id,
		Summary: fmt.Sprintf("Approved write ticket for %s (%s, max %d rows)", rec.APIID, rec.Environment, rec.MaxEstimatedRows),
	})
	return rec, nil
}

func (h *Handler) revokeWriteTicket(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	id := chi.URLParam(r, "id")
	if err := h.store.RevokeWriteTicket(r.Context(), id); err != nil {
		return nil, err
	}
	rec, err := h.store.GetWriteTicket(r.Context(), id)
	if err != nil {
		return nil, err
	}
	audit.Record(r.Context(), h.store, audit.Event{
		ActorID: actor.ID, Action: "write_ticket.revoked", ResourceType: "write_ticket", ResourceID: id,
		Summary: fmt.Sprintf("Revoked write ticket for %s (%s)", rec.APIID, rec.Environment),
	})
	return rec, nil
}
