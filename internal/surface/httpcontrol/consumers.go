package httpcontrol

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/engine/guardrails"
	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/kernel/ids"
	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
	"github.com/bastionsql/bastionsql/internal/surface/httpx"
	"github.com/go-chi/chi/v5"
)

func (h *Handler) handleListConsumers(w http.ResponseWriter, r *http.Request) {
	list, err := h.store.ListConsumers(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	var credsByCons map[string][]store.ConsumerCredentialRecord
	if batchStore, ok := h.store.(interface {
		ListAllConsumerCredentials(context.Context) ([]store.ConsumerCredentialRecord, error)
	}); ok {
		if allCreds, err := batchStore.ListAllConsumerCredentials(r.Context()); err == nil {
			credsByCons = make(map[string][]store.ConsumerCredentialRecord, len(list))
			for _, cr := range allCreds {
				credsByCons[cr.ConsumerID] = append(credsByCons[cr.ConsumerID], cr)
			}
		}
	}
	items := make([]map[string]any, len(list))
	for i, c := range list {
		var creds []store.ConsumerCredentialRecord
		if credsByCons != nil {
			creds = credsByCons[c.ID]
		} else {
			creds, _ = h.store.ListConsumerCredentials(r.Context(), c.ID)
		}
		items[i] = map[string]any{"id": c.ID, "name": c.Name, "kind": c.Kind, "team": c.Team, "allowedCidrs": c.AllowedCIDRs, "status": c.Status, "credentials": creds, "createdAt": c.CreatedAt}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) upsertConsumer(r *http.Request, _ *store.AccountRecord, body struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Kind         string   `json:"kind"`
	Team         string   `json:"team"`
	AllowedCIDRs []string `json:"allowedCidrs"`
}) (any, error) {
	if body.Name == "" {
		return nil, berr.New(berr.CodeValidationFailed, "name is required")
	}
	if err := guardrails.ValidateCIDRs(body.AllowedCIDRs); err != nil {
		return nil, err
	}
	var cleanCIDRs []string
	for _, c := range body.AllowedCIDRs {
		if t := strings.TrimSpace(c); t != "" {
			cleanCIDRs = append(cleanCIDRs, t)
		}
	}
	id := text.FirstNonEmpty(body.ID, ids.New("cons_", 6))
	if err := h.store.UpsertConsumer(r.Context(), store.ConsumerRecord{ID: id, Name: body.Name, Kind: text.FirstNonEmpty(body.Kind, "agent"), Team: body.Team, AllowedCIDRs: cleanCIDRs, Status: "active"}); err != nil {
		return nil, err
	}
	if h.execSvc != nil {
		h.execSvc.InvalidateCatalog()
	}
	return h.store.GetConsumer(r.Context(), id)
}

func (h *Handler) issueCredential(r *http.Request, actor *store.AccountRecord, body struct {
	Name          string `json:"name"`
	ExpiresInDays int    `json:"expiresInDays"`
}) (any, error) {
	consumerID, rawSecret := chi.URLParam(r, "id"), ids.New("bsql_c_", 20)
	var exp *time.Time
	if body.ExpiresInDays > 0 {
		t := time.Now().UTC().Add(time.Duration(body.ExpiresInDays) * 24 * time.Hour)
		exp = &t
	}
	cred := store.ConsumerCredentialRecord{ID: ids.New("cred_", 8), ConsumerID: consumerID, Name: text.FirstNonEmpty(body.Name, "default-key"), Prefix: rawSecret[:12], SecretHash: hash.SHA256Hex([]byte(rawSecret)), ExpiresAt: exp}
	if err := h.store.CreateConsumerCredential(r.Context(), cred); err != nil {
		return nil, err
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{ActorID: actor.ID, Action: "consumer.credential_issued", ResourceType: "consumer", ResourceID: consumerID, Summary: "Consumer API key issued"})
	return map[string]any{"credentialId": cred.ID, "token": rawSecret, "prefix": cred.Prefix, "expiresAt": cred.ExpiresAt}, nil
}

func (h *Handler) upsertBinding(r *http.Request, actor *store.AccountRecord, body struct {
	ID              string     `json:"id"`
	ConsumerID      string     `json:"consumerId"`
	APIID           string     `json:"apiId"`
	Environment     string     `json:"environment"`
	AllowedFields   []string   `json:"allowedFields"`
	RateLimitPerMin int        `json:"rateLimitPerMin"`
	ExpiresAt       *time.Time `json:"expiresAt"`
}) (any, error) {
	if body.ConsumerID == "" || body.APIID == "" {
		return nil, berr.New(berr.CodeValidationFailed, "consumerId and apiId are required")
	}
	env, rate := environment.Normalize(text.FirstNonEmpty(body.Environment, environment.Dev)), body.RateLimitPerMin
	if rate <= 0 {
		rate = 120
	}
	if err := h.store.UpsertBinding(r.Context(), store.AccessBindingRecord{ID: text.FirstNonEmpty(body.ID, ids.New("bind_", 6)), ConsumerID: body.ConsumerID, APIID: body.APIID, Environment: env, AllowedFields: body.AllowedFields, RateLimitPerMin: rate, ApprovedBy: actor.ID, ExpiresAt: body.ExpiresAt}); err != nil {
		return nil, err
	}
	if h.execSvc != nil {
		h.execSvc.InvalidateCatalog()
	}
	return h.store.GetBinding(r.Context(), body.ConsumerID, body.APIID, env)
}
