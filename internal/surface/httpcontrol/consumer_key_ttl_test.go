package httpcontrol

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/go-chi/chi/v5"
)

func TestConsumerKeyTTLPolicy(t *testing.T) {
	cases := []struct {
		name    string
		seconds int
		days    int
		want    time.Duration
		wantErr bool
	}{
		{name: "default when nothing requested", want: defaultConsumerKeyTTL},
		{name: "days", days: 30, want: 30 * 24 * time.Hour},
		{name: "seconds", seconds: 3600, want: time.Hour},
		{name: "seconds win over days", seconds: 600, days: 30, want: 10 * time.Minute},
		{name: "max is the boundary", days: 180, want: maxConsumerKeyTTL},
		{name: "over max rejected", days: 181, wantErr: true},
		{name: "over max in seconds rejected", seconds: int((maxConsumerKeyTTL + time.Hour).Seconds()), wantErr: true},
		{name: "under min rejected", seconds: 60, wantErr: true},
		{name: "negative rejected", days: -1, wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := consumerKeyTTL(tc.seconds, tc.days)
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

func TestIssueConsumerCredentialAlwaysSetsExpiry(t *testing.T) {
	ctx := context.Background()
	st := newControlFixStore(t, "file:ctrl_consumer_key_ttl?mode=memory&cache=shared", "ctrl-hmac-test-secret-0123456789")
	if err := st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "cons_ttl", Name: "TTL Bot", Kind: store.KindAgent, Status: store.StatusActive}); err != nil {
		t.Fatalf("UpsertConsumer: %v", err)
	}
	tokens := createControlTokens(t, st, "admin")
	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	h := NewHandler(st, gov, nil, nil, nil)
	r := chi.NewRouter()
	h.Mount(r)

	issue := func(body map[string]any) (int, map[string]any) {
		rec, raw := doControlReq(r, http.MethodPost, "/api/v1/consumers/cons_ttl/credentials", tokens["admin"], body)
		var out map[string]any
		_ = json.Unmarshal(raw, &out)
		return rec.Code, out
	}

	// Omitting the lifetime still yields the 90-day default, never a permanent key.
	code, out := issue(map[string]any{"name": "svc"})
	if code != http.StatusOK {
		t.Fatalf("default issue status = %d body=%v", code, out)
	}
	exp, ok := out["expiresAt"].(string)
	if !ok {
		t.Fatalf("expected a non-null expiresAt, got %#v", out["expiresAt"])
	}
	parsed, err := time.Parse(time.RFC3339Nano, exp)
	if err != nil {
		t.Fatalf("parse expiresAt %q: %v", exp, err)
	}
	if d := time.Until(parsed); d > defaultConsumerKeyTTL+time.Minute || d < defaultConsumerKeyTTL-time.Minute {
		t.Fatalf("default expiry = %s from now, want ~%s", d, defaultConsumerKeyTTL)
	}
	if out["expiresInSeconds"] != float64(defaultConsumerKeyTTL/time.Second) {
		t.Fatalf("expiresInSeconds = %v, want %v", out["expiresInSeconds"], defaultConsumerKeyTTL/time.Second)
	}
	// The freshly issued key authenticates and carries its expiry through to auth.
	rawKey := out["token"].(string)
	cons, credExp, err := st.AuthenticateConsumerCredential(ctx, hash.SHA256Hex([]byte(rawKey)))
	if err != nil || cons == nil || cons.ID != "cons_ttl" {
		t.Fatalf("fresh key did not authenticate: cons=%+v err=%v", cons, err)
	}
	if credExp == nil {
		t.Fatalf("authenticated credential has no expiry")
	}

	// An explicit lifetime is honoured.
	code, out = issue(map[string]any{"name": "week", "expiresInDays": 7})
	if code != http.StatusOK {
		t.Fatalf("7-day issue status = %d body=%v", code, out)
	}
	if parsed, err := time.Parse(time.RFC3339Nano, out["expiresAt"].(string)); err != nil {
		t.Fatalf("parse explicit expiresAt: %v", err)
	} else if d := time.Until(parsed); d > 7*24*time.Hour+time.Minute || d < 7*24*time.Hour-time.Minute {
		t.Fatalf("explicit expiry = %s from now, want ~7 days", d)
	}

	// Over the cap and negative values are rejected, not clamped.
	if code, out = issue(map[string]any{"name": "forever", "expiresInDays": 365}); code != http.StatusBadRequest {
		t.Fatalf("over-cap issue status = %d body=%v", code, out)
	}
	if code, out = issue(map[string]any{"name": "negative", "expiresInDays": -1}); code != http.StatusBadRequest {
		t.Fatalf("negative-days issue status = %d body=%v", code, out)
	}
	if code, out = issue(map[string]any{"name": "too-short", "expiresInSeconds": 60}); code != http.StatusBadRequest {
		t.Fatalf("under-min issue status = %d body=%v", code, out)
	}

	// Every stored credential has an expiry, including the ones created above.
	all, err := st.ListAllConsumerCredentials(ctx)
	if err != nil {
		t.Fatalf("ListAllConsumerCredentials: %v", err)
	}
	var creds []store.ConsumerCredentialRecord
	for _, c := range all {
		if c.ConsumerID == "cons_ttl" {
			creds = append(creds, c)
		}
	}
	if len(creds) != 2 {
		t.Fatalf("stored credentials = %d, want 2", len(creds))
	}
	for _, c := range creds {
		if c.ExpiresAt == nil {
			t.Fatalf("credential %s was stored without an expiry", c.ID)
		}
	}
}
