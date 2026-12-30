package governance

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// Notification is the provider-neutral rendering of a domain event. Webhook
// payloads for chat providers are built from it, so no event payload field is
// forwarded unless it appears in Lines.
type Notification struct {
	EventID string
	Type    string
	Title   string
	Summary string
	URL     string
	Lines   []NotificationLine
}

type NotificationLine struct{ Label, Value string }

// WebhookFormatForURL detects chat providers from the webhook host. Unknown
// hosts keep the generic signed JSON event payload.
func WebhookFormatForURL(rawURL string) string {
	host := strings.ToLower(WebhookHost(rawURL))
	if host == "" {
		return "generic"
	}
	switch {
	case strings.Contains(host, "feishu.cn"), strings.Contains(host, "larksuite.com"), strings.Contains(host, "larkoffice.com"):
		return "feishu"
	case strings.Contains(host, "slack.com"):
		return "slack"
	case strings.Contains(host, "office.com"), strings.Contains(host, "office365.com"):
		return "teams"
	case strings.Contains(host, "qyapi.weixin.qq.com"):
		return "wecom"
	default:
		return "generic"
	}
}

// BuildNotification renders a human-readable card for the event. Only known
// scalar metadata keys are included; tokens, secrets, URLs and connection
// strings never leave the control plane through a chat channel.
func BuildNotification(ev store.DomainEvent, baseURL string) Notification {
	n := Notification{EventID: ev.ID, Type: ev.Type, Title: notificationTitle(ev.Type)}
	seen := map[string]bool{}
	add := func(label, value string) {
		value = strings.TrimSpace(value)
		if value == "" || seen[label] {
			return
		}
		if len(value) > 240 {
			value = value[:240] + "…"
		}
		seen[label] = true
		n.Lines = append(n.Lines, NotificationLine{Label: label, Value: value})
	}
	add("API", ev.APIID)
	add("Environment", ev.Environment)
	add("Consumer", ev.ConsumerID)
	for _, key := range []struct{ key, label string }{
		{"apiId", "API"}, {"environment", "Environment"}, {"consumerId", "Consumer"},
		{"candidateId", "Candidate"}, {"requestId", "Request"}, {"bindingId", "Grant"},
		{"state", "State"}, {"decision", "Decision"}, {"windowDays", "Reminder window"}, {"window", "Window"}, {"limit", "Limit"},
		{"expiresAt", "Expires at"}, {"reason", "Reason"}, {"comment", "Comment"},
	} {
		if n.HasLine(key.label) {
			continue
		}
		add(key.label, payloadScalar(ev.Payload, key.key))
	}
	n.URL = notificationLink(ev, baseURL)
	n.Summary = notificationSummary(n)
	return n
}

func (n Notification) HasLine(label string) bool {
	for _, line := range n.Lines {
		if line.Label == label {
			return true
		}
	}
	return false
}

var notificationTitles = map[string]string{
	"candidate.proposed":       "Release candidate awaiting review",
	"candidate.approved":       "Release candidate approved",
	"candidate.rejected":       "Release candidate changes requested",
	"candidate.activated":      "Release candidate activated",
	"release.activated":        "Release activated",
	"release.rolled_back":      "Release rolled back",
	"access_request.pending":   "Access request awaiting review",
	"access_request.created":   "Access request awaiting review",
	"access_request.submitted": "Access request awaiting review",
	"access_request.approved":  "Access request approved",
	"access_request.rejected":  "Access request rejected",
	"grant.expiring":           "Grant expires soon",
	"write_ticket.pending":     "Write ticket awaiting approval",
	"write_ticket.approved":    "Write ticket approved",
	"rate_limit.triggered":     "Rate limit triggered",
	"webhook.test":             "Webhook test delivery",
	"usage.anomaly":            "Usage anomaly detected",
}

func notificationTitle(evType string) string {
	if title, ok := notificationTitles[evType]; ok {
		return title
	}
	return "BastionSQL event: " + evType
}

func notificationSummary(n Notification) string {
	var parts []string
	for _, line := range n.Lines {
		switch line.Label {
		case "API", "Consumer", "Environment", "State":
			parts = append(parts, line.Label+": "+line.Value)
		}
	}
	return strings.Join(parts, " · ")
}

func notificationLink(ev store.DomainEvent, baseURL string) string {
	path, query := "/", url.Values{}
	switch {
	case strings.HasPrefix(ev.Type, "candidate."):
		path = "/governance"
		if id := payloadScalar(ev.Payload, "candidateId"); id != "" {
			query.Set("candidate", id)
		}
	case strings.HasPrefix(ev.Type, "access_request."):
		path = "/governance"
		if id := payloadScalar(ev.Payload, "requestId"); id != "" {
			query.Set("request", id)
		}
	case ev.Type == "grant.expiring":
		path = "/governance"
		query.Set("tab", "reviews")
		if id := payloadScalar(ev.Payload, "bindingId"); id != "" {
			query.Set("binding", id)
		}
	case strings.HasPrefix(ev.Type, "write_ticket."):
		path = "/consumers"
	case strings.HasPrefix(ev.Type, "rate_limit."), ev.Type == "usage.anomaly":
		path = "/observability"
		if id := payloadScalar(ev.Payload, "consumerId"); id != "" {
			query.Set("consumer", id)
		}
	case strings.HasPrefix(ev.Type, "release."):
		path = "/catalog"
	}
	if len(query) > 0 {
		path += "?" + query.Encode()
	}
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		return path
	}
	return base + path
}

func payloadScalar(payload map[string]any, key string) string {
	if payload == nil {
		return ""
	}
	low := strings.ToLower(key)
	for _, banned := range []string{"token", "secret", "password", "dsn", "connection", "url"} {
		if strings.Contains(low, banned) {
			return ""
		}
	}
	switch v := payload[key].(type) {
	case string:
		return v
	case bool:
		return fmt.Sprintf("%t", v)
	case json.Number:
		return v.String()
	case int:
		return fmt.Sprintf("%d", v)
	case int64:
		return fmt.Sprintf("%d", v)
	case float64:
		return strings.TrimRight(strings.TrimRight(fmt.Sprintf("%f", v), "0"), ".")
	default:
		return ""
	}
}

// RenderWebhookPayload converts a notification to the provider's native card
// format. Generic webhooks keep the full signed domain event.
func RenderWebhookPayload(format string, ev store.DomainEvent, n Notification) ([]byte, error) {
	switch format {
	case "feishu":
		return json.Marshal(map[string]any{
			"msg_type": "interactive",
			"card": map[string]any{
				"config": map[string]any{"wide_screen_mode": true},
				"header": map[string]any{
					"template": "blue",
					"title":    map[string]any{"tag": "plain_text", "content": n.Title},
				},
				"elements": feishuElements(n),
			},
		})
	case "slack":
		return json.Marshal(map[string]any{
			"text":   n.Title,
			"blocks": slackBlocks(n),
		})
	case "teams":
		payload := map[string]any{
			"@type":      "MessageCard",
			"@context":   "https://schema.org/extensions",
			"summary":    n.Title,
			"themeColor": "2F6FEB",
			"title":      n.Title,
			"text":       markdownBody(n),
		}
		if isAbsoluteURL(n.URL) {
			payload["potentialAction"] = []map[string]any{{
				"@type": "OpenUri", "name": "Open in BastionSQL",
				"targets": []map[string]any{{"os": "default", "uri": n.URL}},
			}}
		}
		return json.Marshal(payload)
	case "wecom":
		return json.Marshal(map[string]any{
			"msgtype":  "markdown",
			"markdown": map[string]any{"content": markdownBody(n)},
		})
	default:
		return json.Marshal(ev)
	}
}

func feishuElements(n Notification) []map[string]any {
	body := markdownBody(n)
	elements := []map[string]any{{"tag": "div", "text": map[string]any{"tag": "lark_md", "content": body}}}
	if isAbsoluteURL(n.URL) {
		elements = append(elements, map[string]any{
			"tag": "action",
			"actions": []map[string]any{{
				"tag": "button", "type": "primary",
				"text": map[string]any{"tag": "plain_text", "content": "Open in BastionSQL"},
				"url":  n.URL,
			}},
		})
	}
	return elements
}

func slackBlocks(n Notification) []map[string]any {
	blocks := []map[string]any{
		{"type": "header", "text": map[string]any{"type": "plain_text", "text": n.Title}},
		{"type": "section", "text": map[string]any{"type": "mrkdwn", "text": markdownBody(n)}},
	}
	if isAbsoluteURL(n.URL) {
		blocks = append(blocks, map[string]any{
			"type": "actions",
			"elements": []map[string]any{{
				"type": "button", "text": map[string]any{"type": "plain_text", "text": "Open in BastionSQL"},
				"url": n.URL,
			}},
		})
	}
	return blocks
}

func markdownBody(n Notification) string {
	var b strings.Builder
	b.WriteString("**" + n.Title + "**")
	for _, line := range n.Lines {
		b.WriteString("\n**" + line.Label + ":** " + line.Value)
	}
	if n.URL != "" {
		if isAbsoluteURL(n.URL) {
			b.WriteString("\n[Open in BastionSQL](" + n.URL + ")")
		} else {
			b.WriteString("\nWorkbench: " + n.URL)
		}
	}
	return b.String()
}

func isAbsoluteURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
}

// ValidateNotificationEvents checks a configured event pattern list.
func ValidateNotificationEvents(patterns []string) error {
	for _, p := range patterns {
		p = strings.TrimSpace(p)
		if p == "" || p == "*" || !strings.ContainsAny(p, " \t\r\n") {
			continue
		}
		return berr.New(berr.CodeValidationFailed, "notification event patterns must not contain whitespace")
	}
	return nil
}
