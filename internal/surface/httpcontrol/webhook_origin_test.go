package httpcontrol

import (
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
)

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

func TestWebhookTargetPolicy(t *testing.T) {
	reg := datasource.NewRegistry(nil, datasource.NewNetGuard([]string{"hooks.example.com"}, false))
	defer reg.Close()
	h := Handler{dsRegistry: reg}
	for _, tc := range []struct {
		raw   string
		valid bool
	}{
		{" https://hooks.example.com:8443/path?secret=abc ", true},
		{"http://hooks.example.com/path", true},
		{"ftp://hooks.example.com", false},
		{"https:///missing", false},
		{"https://other.example.com", false},
	} {
		if err := h.validateWebhookURL(tc.raw); (err == nil) != tc.valid {
			t.Errorf("url %q: %v", tc.raw, err)
		}
	}
}
