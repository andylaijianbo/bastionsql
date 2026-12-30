package httpcontrol

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/go-chi/chi/v5"
)

func TestAuthorTokenTTLPolicy(t *testing.T) {
	cases := []struct {
		name    string
		seconds int
		days    int
		want    time.Duration
		wantErr bool
	}{
		{name: "default when nothing requested", want: defaultAuthorTokenTTL},
		{name: "days", days: 7, want: 7 * 24 * time.Hour},
		{name: "seconds", seconds: 3600, want: time.Hour},
		{name: "seconds win over days", seconds: 600, days: 30, want: 10 * time.Minute},
		{name: "max is the boundary", days: 30, want: maxAuthorTokenTTL},
		{name: "over max rejected", days: 31, wantErr: true},
		{name: "over max in seconds rejected", seconds: int((maxAuthorTokenTTL + time.Hour).Seconds()), wantErr: true},
		{name: "under min rejected", seconds: 60, wantErr: true},
		{name: "negative rejected", days: -1, wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := authorTokenTTL(tc.seconds, tc.days)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected an error, got ttl=%s", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Fatalf("ttl = %s, want %s", got, tc.want)
			}
		})
	}
}

func TestIssueAuthorTokenAlwaysSetsExpiry(t *testing.T) {
	ctx := context.Background()
	st := newControlFixStore(t, "file:ctrl_token_ttl?mode=memory&cache=shared", "ctrl-hmac-test-secret-0123456789")
	if err := st.UpsertAccount(ctx, store.AccountRecord{ID: "author", Name: "Author", Kind: "human", Roles: []string{rbac.RoleAuthor}, Status: "active"}); err != nil {
		t.Fatalf("UpsertAccount: %v", err)
	}
	tokens := createControlTokens(t, st, "admin", "author")
	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	h := NewHandler(st, gov, nil, nil, nil)
	r := chi.NewRouter()
	h.Mount(r)

	issue := func(actor, target string, body map[string]any) (int, map[string]any) {
		rec, raw := doControlReq(r, http.MethodPost, "/api/v1/accounts/"+target+"/tokens", tokens[actor], body)
		var out map[string]any
		_ = json.Unmarshal(raw, &out)
		return rec.Code, out
	}

	// A self-service request with no lifetime still gets the default TTL.
	code, out := issue("author", "author", map[string]any{"name": "laptop"})
	if code != http.StatusOK {
		t.Fatalf("default issue status = %d body=%v", code, out)
	}
	if out["expiresAt"] == nil {
		t.Fatalf("expected a non-null expiresAt, got %v", out)
	}
	exp, ok := out["expiresAt"].(string)
	if !ok {
		t.Fatalf("expiresAt is not a string: %#v", out["expiresAt"])
	}
	parsed, err := time.Parse(time.RFC3339Nano, exp)
	if err != nil {
		t.Fatalf("parse expiresAt %q: %v", exp, err)
	}
	if d := time.Until(parsed); d > defaultAuthorTokenTTL+time.Minute || d < defaultAuthorTokenTTL-time.Minute {
		t.Fatalf("default expiry = %s from now, want ~%s", d, defaultAuthorTokenTTL)
	}
	if out["expiresInSeconds"] != float64(defaultAuthorTokenTTL/time.Second) {
		t.Fatalf("expiresInSeconds = %v, want %v", out["expiresInSeconds"], defaultAuthorTokenTTL/time.Second)
	}

	// expiresInSeconds is honoured and the issued token works.
	code, out = issue("author", "author", map[string]any{"name": "short", "expiresInSeconds": 3600})
	if code != http.StatusOK {
		t.Fatalf("short issue status = %d body=%v", code, out)
	}
	raw := out["token"].(string)
	if rec, body := doControlReq(r, http.MethodGet, "/api/v1/apis", raw, nil); rec.Code != http.StatusOK {
		t.Fatalf("freshly issued short token was rejected: status = %d body=%s", rec.Code, body)
	}

	// A lifetime beyond the cap is rejected rather than silently shortened.
	code, out = issue("admin", "author", map[string]any{"name": "forever", "expiresInDays": 365})
	if code != http.StatusBadRequest {
		t.Fatalf("over-cap issue status = %d body=%v", code, out)
	}

	// Admins cannot mint permanent tokens either.
	code, out = issue("admin", "author", map[string]any{"name": "negative", "expiresInDays": -1})
	if code != http.StatusBadRequest {
		t.Fatalf("negative-days issue status = %d body=%v", code, out)
	}
}
