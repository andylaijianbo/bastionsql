package httpcontrol

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
	"github.com/go-chi/chi/v5"
)

func (h *Handler) upsertComponent(r *http.Request, actor *store.AccountRecord, body contract.ComponentSpec) (any, error) {
	kind := strings.TrimSpace(body.Kind)
	if !contract.IsComponentKind(kind) {
		kinds := contract.ComponentKinds()
		last := len(kinds) - 1
		return nil, berr.New(berr.CodeValidationFailed, "kind must be "+strings.Join(kinds[:last], ", ")+", or "+kinds[last])
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		return nil, berr.New(berr.CodeValidationFailed, "component name is required")
	}
	id := strings.ToLower(strings.TrimSpace(text.FirstNonEmpty(body.ID, ids.New("comp_", 6))))
	if !ids.ValidSlug(id) {
		return nil, berr.New(berr.CodeValidationFailed, "component id must be lowercase alphanumeric slug")
	}
	spec := body.EffectiveSpec()
	if !json.Valid(spec) {
		return nil, berr.New(berr.CodeValidationFailed, "component spec must be valid JSON")
	}
	rec := store.ComponentRecord{ID: id, Kind: kind, Name: name, Description: strings.TrimSpace(body.Description), SpecJSON: spec, CreatedBy: actor.ID}
	if err := h.store.UpsertComponent(r.Context(), rec); err != nil {
		return nil, err
	}
	audit.Record(r.Context(), h.store, audit.Event{ActorID: actor.ID, Action: "component.upserted", ResourceType: "component", ResourceID: id, Summary: fmt.Sprintf("Upserted %s component %s", kind, id)})
	return h.store.GetComponent(r.Context(), id)
}

func (h *Handler) deleteComponent(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	id := chi.URLParam(r, "id")
	if err := h.store.DeleteComponent(r.Context(), id); err != nil {
		return nil, mapNotFoundErr(err, "Component not found")
	}
	audit.Record(r.Context(), h.store, audit.Event{ActorID: actor.ID, Action: "component.deleted", ResourceType: "component", ResourceID: id, Summary: "Deleted API component"})
	return map[string]any{"deleted": true, "id": id}, nil
}

func (h *Handler) validateWebhookURL(rawURL string) error {
	host := governance.WebhookHost(rawURL)
	if host == "" {
		return berr.New(berr.CodeValidationFailed, "Webhook URL must use http or https scheme with a valid host")
	}
	if h.dsRegistry != nil {
		return h.dsRegistry.ValidateHost(host)
	}
	return nil
}

func (h *Handler) upsertWebhook(r *http.Request, actor *store.AccountRecord, body struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	URL     string   `json:"url"`
	Events  []string `json:"events"`
	Secret  string   `json:"secret"`
	Enabled *bool    `json:"enabled"`
}) (any, error) {
	if strings.TrimSpace(body.Name) == "" {
		return nil, berr.New(berr.CodeValidationFailed, "webhook name is required")
	}
	if err := h.validateWebhookURL(body.URL); err != nil {
		return nil, err
	}
	id := strings.ToLower(strings.TrimSpace(text.FirstNonEmpty(body.ID, ids.New("wh_", 6))))
	if !ids.ValidSlug(id) {
		return nil, berr.New(berr.CodeValidationFailed, "webhook id must be lowercase alphanumeric slug")
	}
	enabled := body.Enabled == nil || *body.Enabled
	events := body.Events
	if len(events) == 0 {
		events = []string{"*"}
	}
	rec := store.WebhookRecord{
		ID: id, Name: strings.TrimSpace(body.Name), URL: strings.TrimSpace(body.URL),
		Events: events, Secret: body.Secret, Enabled: enabled, CreatedBy: actor.ID,
	}
	if err := h.store.UpsertWebhook(r.Context(), rec); err != nil {
		return nil, err
	}
	audit.Record(r.Context(), h.store, audit.Event{ActorID: actor.ID, Action: "webhook.upserted", ResourceType: "webhook", ResourceID: id, Summary: fmt.Sprintf("Configured webhook %s -> %s", id, webhookOrigin(rec.URL))})
	saved, err := h.store.GetWebhook(r.Context(), id)
	if saved != nil {
		saved.Secret = ""
	}
	return saved, err
}

// webhookOrigin keeps only scheme and host for the audit chain, which is
// immutable: hosted webhook URLs often carry their secret in the path or query.
func webhookOrigin(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return "(invalid URL)"
	}
	return u.Scheme + "://" + u.Host
}

func (h *Handler) deleteWebhook(r *http.Request, actor *store.AccountRecord, _ struct{}) (any, error) {
	id := chi.URLParam(r, "id")
	if err := h.store.DeleteWebhook(r.Context(), id); err != nil {
		return nil, mapNotFoundErr(err, "Webhook not found")
	}
	audit.Record(r.Context(), h.store, audit.Event{ActorID: actor.ID, Action: "webhook.deleted", ResourceType: "webhook", ResourceID: id, Summary: "Deleted outbound webhook"})
	return map[string]any{"deleted": true, "id": id}, nil
}

func (h *Handler) testWebhook(r *http.Request, _ *store.AccountRecord, _ struct{}) (any, error) {
	if h.webhookDisp == nil {
		return nil, berr.New(berr.CodeExecutionFailed, "Webhook dispatcher is not active")
	}
	id := chi.URLParam(r, "id")
	status, err := h.webhookDisp.SendTest(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nil, berr.New(berr.CodeNotFound, "Webhook not found")
		}
		if status > 0 {
			return nil, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Webhook endpoint returned HTTP %d", status), map[string]any{"upstreamStatus": status, "attempts": governance.WebhookMaxAttempts})
		}
		return nil, berr.Internal(berr.CodeExecutionFailed, "Webhook endpoint is unreachable", err, map[string]any{"attempts": governance.WebhookMaxAttempts})
	}
	return map[string]any{"delivered": true, "status": status, "id": id}, nil
}
