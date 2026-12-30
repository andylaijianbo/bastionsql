package governance

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func TestWebhookFormatForURL(t *testing.T) {
	cases := map[string]string{
		"https://open.feishu.cn/open-apis/bot/v2/hook/abc":   "feishu",
		"https://open.larksuite.com/open-apis/bot/v2/hook/x": "feishu",
		"https://hooks.slack.com/services/T/B/X":             "slack",
		"https://example.webhook.office.com/webhookb2/x":     "teams",
		"https://qyapi.weixin.qq.com/cgi-bin/webhook/send":   "wecom",
		"https://example.com/hooks/orders":                   "generic",
	}
	for raw, want := range cases {
		if got := WebhookFormatForURL(raw); got != want {
			t.Fatalf("WebhookFormatForURL(%q) = %q, want %q", raw, got, want)
		}
	}
}

func TestBuildNotificationOmitsSecretsAndBuildsDeepLink(t *testing.T) {
	ev := store.DomainEvent{
		ID: "evt_1", Type: "candidate.proposed", APIID: "orders", Environment: "prod",
		Payload: map[string]any{
			"candidateId": "cand_42", "state": "PROPOSED", "reason": "Add refund fields",
			"token": "bsql_secret", "dsn": "postgres://user:pass@db/orders", "upstreamUrl": "https://internal",
		},
	}
	n := BuildNotification(ev, "https://bastion.example.com/")
	if n.Title == "" || n.URL != "https://bastion.example.com/governance?candidate=cand_42" {
		t.Fatalf("unexpected notification: %+v", n)
	}
	raw, _ := json.Marshal(n)
	for _, secret := range []string{"bsql_secret", "postgres://", "internal"} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("notification leaked %q: %s", secret, raw)
		}
	}
	if !strings.Contains(string(raw), "cand_42") {
		t.Fatalf("notification is missing the candidate id: %s", raw)
	}
}

func TestRenderWebhookPayloadFormats(t *testing.T) {
	ev := store.DomainEvent{ID: "evt_2", Type: "access_request.pending", APIID: "orders", Environment: "prod", ConsumerID: "app-1",
		Payload: map[string]any{"requestId": "req_9", "state": "PENDING"}}
	n := BuildNotification(ev, "https://bastion.example.com")

	feishu, err := RenderWebhookPayload("feishu", ev, n)
	if err != nil || !strings.Contains(string(feishu), `"msg_type":"interactive"`) || !strings.Contains(string(feishu), "Open in BastionSQL") {
		t.Fatalf("unexpected Feishu payload: %s (%v)", feishu, err)
	}
	slack, err := RenderWebhookPayload("slack", ev, n)
	if err != nil || !strings.Contains(string(slack), `"blocks"`) || !strings.Contains(string(slack), "Access request") {
		t.Fatalf("unexpected Slack payload: %s (%v)", slack, err)
	}
	teams, err := RenderWebhookPayload("teams", ev, n)
	if err != nil || !strings.Contains(string(teams), `"MessageCard"`) {
		t.Fatalf("unexpected Teams payload: %s (%v)", teams, err)
	}
	wecom, err := RenderWebhookPayload("wecom", ev, n)
	if err != nil || !strings.Contains(string(wecom), `"msgtype":"markdown"`) {
		t.Fatalf("unexpected WeCom payload: %s (%v)", wecom, err)
	}
	generic, err := RenderWebhookPayload("generic", ev, n)
	if err != nil || !strings.Contains(string(generic), `"type":"access_request.pending"`) || !strings.Contains(string(generic), "req_9") {
		t.Fatalf("generic payload must remain the full domain event: %s (%v)", generic, err)
	}
}

func TestExpiryReminderWindow(t *testing.T) {
	now := time.Now().UTC()
	cases := []struct {
		expires time.Time
		want    int
	}{
		{now.Add(12 * time.Hour), 1},
		{now.AddDate(0, 0, 3), 7},
		{now.AddDate(0, 0, 15), 30},
		{now.AddDate(0, 0, 45), 0},
		{now.Add(-time.Hour), 0},
	}
	for _, tc := range cases {
		expires := tc.expires
		if got := expiryReminderWindow(store.AccessBindingRecord{ExpiresAt: &expires}, now); got != tc.want {
			t.Fatalf("expiry %s: got window %d, want %d", expires, got, tc.want)
		}
	}
}

func TestValidateEmailConfig(t *testing.T) {
	if err := ValidateEmailConfig(EmailConfig{}); err != nil {
		t.Fatalf("empty email config should be disabled, got %v", err)
	}
	if err := ValidateEmailConfig(EmailConfig{Addr: "smtp.example.com:587"}); err == nil {
		t.Fatal("expected missing From to be rejected")
	}
	if err := ValidateEmailConfig(EmailConfig{Addr: "smtp.example.com", From: "ops@example.com", To: []string{"ops@example.com"}}); err == nil {
		t.Fatal("expected a missing port to be rejected")
	}
	if err := ValidateEmailConfig(EmailConfig{Addr: "smtp.example.com:587", From: "ops@example.com", To: []string{"not-an-address"}}); err == nil {
		t.Fatal("expected invalid recipients to be rejected")
	}
	if err := ValidateEmailConfig(EmailConfig{Addr: "smtp.example.com:587", From: "ops@example.com", To: []string{"oncall@example.com"}}); err != nil {
		t.Fatalf("valid config rejected: %v", err)
	}
}
