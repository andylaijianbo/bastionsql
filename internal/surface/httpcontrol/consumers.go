package httpcontrol

import (
	"fmt"
	"net/http"
	"time"

	"github.com/andylaijianbo/bastionsql/internal/kernel/allowlist"
	"github.com/andylaijianbo/bastionsql/internal/kernel/authn"
	"github.com/andylaijianbo/bastionsql/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/andylaijianbo/bastionsql/internal/store/audit"
	"github.com/andylaijianbo/bastionsql/internal/surface/httpx"
	"github.com/go-chi/chi/v5"
)

func (h *Handler) handleListConsumers(w http.ResponseWriter, r *http.Request) {
	list, err := h.store.ListConsumers(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	allCreds, err := h.store.ListAllConsumerCredentials(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	credsByCons := make(map[string][]store.ConsumerCredentialRecord, len(list))
	for _, cr := range allCreds {
		credsByCons[cr.ConsumerID] = append(credsByCons[cr.ConsumerID], cr)
	}
	items := make([]map[string]any, len(list))
	for i, c := range list {
		items[i] = map[string]any{"id": c.ID, "name": c.Name, "kind": c.Kind, "team": c.Team, "allowedCidrs": c.AllowedCIDRs, "status": c.Status, "credentials": credsByCons[c.ID], "createdAt": c.CreatedAt}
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
	cleanCIDRs, bad := allowlist.Normalize(body.AllowedCIDRs)
	if bad != nil {
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid CIDR or IP address %q: %v", bad.Raw, bad.Cause))
	}
	id := text.FirstNonEmpty(body.ID, ids.New("cons_", 6))
	if err := h.store.UpsertConsumer(r.Context(), store.ConsumerRecord{ID: id, Name: body.Name, Kind: text.FirstNonEmpty(body.Kind, store.KindAgent), Team: body.Team, AllowedCIDRs: cleanCIDRs, Status: store.StatusActive}); err != nil {
		return nil, err
	}
	if h.execSvc != nil {
		h.execSvc.Catalog().Invalidate()
	}
	return h.store.GetConsumer(r.Context(), id)
}

const (
	defaultConsumerKeyTTL = 90 * 24 * time.Hour
	minConsumerKeyTTL     = 5 * time.Minute
	maxConsumerKeyTTL     = 180 * 24 * time.Hour
)

// consumerKeyTTL resolves the lifetime requested for a new consumer API key.
// Consumer keys are never permanent: see credentialTTL for the policy.
func consumerKeyTTL(seconds, days int) (time.Duration, error) {
	return credentialTTL(seconds, days, defaultConsumerKeyTTL, minConsumerKeyTTL, maxConsumerKeyTTL, "consumer key")
}

func (h *Handler) issueCredential(r *http.Request, actor *store.AccountRecord, body struct {
	Name             string `json:"name"`
	ExpiresInDays    int    `json:"expiresInDays"`
	ExpiresInSeconds int    `json:"expiresInSeconds"`
}) (any, error) {
	ttl, err := consumerKeyTTL(body.ExpiresInSeconds, body.ExpiresInDays)
	if err != nil {
		return nil, err
	}
	consumerID, minted := chi.URLParam(r, "id"), authn.NewConsumerToken()
	rawSecret := minted.Raw
	exp := time.Now().UTC().Add(ttl)
	cred := store.ConsumerCredentialRecord{ID: ids.New("cred_", 8), ConsumerID: consumerID, Name: text.FirstNonEmpty(body.Name, "default-key"), Prefix: minted.Prefix, SecretHash: minted.Hash, ExpiresAt: &exp}
	if err := h.store.CreateConsumerCredential(r.Context(), cred); err != nil {
		return nil, err
	}
	audit.Record(r.Context(), h.store, audit.Event{ActorID: actor.ID, Action: "consumer.credential_issued", ResourceType: "consumer", ResourceID: consumerID, Summary: fmt.Sprintf("Consumer API key %s issued, expires %s", cred.ID, exp.Format(time.RFC3339))})
	return map[string]any{"credentialId": cred.ID, "token": rawSecret, "prefix": cred.Prefix, "expiresAt": cred.ExpiresAt, "expiresInSeconds": int(ttl / time.Second)}, nil
}

func (h *Handler) upsertBinding(r *http.Request, actor *store.AccountRecord, body struct {
	ID                  string     `json:"id"`
	ConsumerID          string     `json:"consumerId"`
	APIID               string     `json:"apiId"`
	Environment         string     `json:"environment"`
	AllowedFields       []string   `json:"allowedFields"`
	RateLimitPerMin     int        `json:"rateLimitPerMin"`
	DailyRequestQuota   int        `json:"dailyRequestQuota"`
	MonthlyRequestQuota int        `json:"monthlyRequestQuota"`
	MaxRowsPerRequest   int        `json:"maxRowsPerRequest"`
	DailyRowBudget      int64      `json:"dailyRowBudget"`
	MonthlyRowBudget    int64      `json:"monthlyRowBudget"`
	DailyByteBudget     int64      `json:"dailyByteBudget"`
	ExpiresAt           *time.Time `json:"expiresAt"`
}) (any, error) {
	if body.ConsumerID == "" || body.APIID == "" {
		return nil, berr.New(berr.CodeValidationFailed, "consumerId and apiId are required")
	}
	env, rate := environment.Normalize(text.FirstNonEmpty(body.Environment, environment.Dev)), body.RateLimitPerMin
	if rate <= 0 {
		rate = store.DefaultBindingRateLimitPerMin
	}
	if body.DailyRequestQuota < 0 || body.MonthlyRequestQuota < 0 || body.MaxRowsPerRequest < 0 || body.DailyRowBudget < 0 || body.MonthlyRowBudget < 0 || body.DailyByteBudget < 0 {
		return nil, berr.New(berr.CodeValidationFailed, "Quota values must be zero (unlimited) or positive")
	}
	if err := h.store.UpsertBinding(r.Context(), store.AccessBindingRecord{
		ID: text.FirstNonEmpty(body.ID, ids.New("bind_", 6)), ConsumerID: body.ConsumerID, APIID: body.APIID, Environment: env,
		AllowedFields: body.AllowedFields, RateLimitPerMin: rate,
		DailyRequestQuota: body.DailyRequestQuota, MonthlyRequestQuota: body.MonthlyRequestQuota,
		MaxRowsPerRequest: body.MaxRowsPerRequest, DailyRowBudget: body.DailyRowBudget,
		MonthlyRowBudget: body.MonthlyRowBudget, DailyByteBudget: body.DailyByteBudget,
		ApprovedBy: actor.ID, ExpiresAt: body.ExpiresAt,
	}); err != nil {
		return nil, err
	}
	if h.execSvc != nil {
		h.execSvc.Catalog().Invalidate()
	}
	return h.store.GetBinding(r.Context(), body.ConsumerID, body.APIID, env)
}
