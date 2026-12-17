package httpcontrol

import "testing"

func TestWebhookOriginDropsSecretsFromAuditText(t *testing.T) {
	for raw, want := range map[string]string{
		"https://hooks.slack.com/services/T000/B000/XXXXSECRET": "https://hooks.slack.com",
		"https://example.com/hook?token=abc":                    "https://example.com",
		"http://10.0.0.5:8080/notify":                           "http://10.0.0.5:8080",
		"not a url":                                             "(invalid URL)",
	} {
		if got := webhookOrigin(raw); got != want {
			t.Errorf("webhookOrigin(%q) = %q, want %q", raw, got, want)
		}
	}
}
