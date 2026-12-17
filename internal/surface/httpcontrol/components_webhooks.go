package httpcontrol

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/ids"
	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
	"github.com/go-chi/chi/v5"
)

func (h *Handler) upsertComponent(r *http.Request, actor *store.AccountRecord, body struct {
	ID          string          `json:"id"`
	Kind        string          `json:"kind"`
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Spec        json.RawMessage `json:"spec"`
}) (any, error) {
	kind := strings.TrimSpace(body.Kind)
	switch kind {
	case "param_schema", "mask_profile", "row_scope", "guardrail_profile":
	default:
		return nil, berr.New(berr.CodeValidationFailed, "kind must be param_schema, mask_profile, row_scope, or guardrail_profile")
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		return nil, berr.New(berr.CodeValidationFailed, "component name is required")
	}
	id := strings.ToLower(strings.TrimSpace(text.FirstNonEmpty(body.ID, ids.New("comp_", 6))))
	if !slugIDPattern.MatchString(id) {
		return nil, berr.New(berr.CodeValidationFailed, "component id must be lowercase alphanumeric slug")
	}
	spec := bytesTrimOrEmpty(body.Spec)
	if len(spec) == 0 {
		spec = json.RawMessage(`{}`)
	}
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

func bytesTrimOrEmpty(raw json.RawMessage) json.RawMessage {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" {
		return nil
	}
	return json.RawMessage(s)
}

func (h *Handler) validateWebhookURL(rawURL string) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return berr.New(berr.CodeValidationFailed, "Webhook URL must use http or https scheme with a valid host")
	}
	if h.dsRegistry != nil && h.dsRegistry.NetGuard() != nil {
		return h.dsRegistry.NetGuard().ValidateHost(u.Hostname())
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
	if !slugIDPattern.MatchString(id) {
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
		return nil, mapNotFoundErr(err, "Webhook not found")
	}
	return map[string]any{"delivered": true, "status": status, "id": id}, nil
}
