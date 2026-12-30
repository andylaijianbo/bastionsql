package httpcontrol

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func newOIDCTestStore(t *testing.T, path string) *sqlite.Store {
	t.Helper()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(context.Background(), path, migrations.FS, kr, []byte("oidc-hmac-test-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestOIDCConfigAndStart(t *testing.T) {
	st := newOIDCTestStore(t, ":memory:")
	h := NewHandler(st, nil, nil, nil, nil)
	h.SetOIDCLogin(OIDCLoginConfig{
		ClientID: "bastion-client", AuthURL: "https://idp.example.com/authorize", TokenURL: "https://idp.example.com/token",
		Issuer: "https://idp.example.com", Scopes: "openid email profile",
	})

	cfgRec := httptest.NewRecorder()
	h.handleOIDCConfig(cfgRec, httptest.NewRequest(http.MethodGet, "/auth/oidc/config", nil))
	if cfgRec.Code != http.StatusOK || !strings.Contains(cfgRec.Body.String(), `"enabled":true`) {
		t.Fatalf("config response = %d %s", cfgRec.Code, cfgRec.Body.String())
	}

	rec := httptest.NewRecorder()
	h.handleOIDCStart(rec, httptest.NewRequest(http.MethodGet, "http://bastion.example.com/auth/oidc/start", nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("start status = %d, body=%s", rec.Code, rec.Body.String())
	}
	loc, err := url.Parse(rec.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	q := loc.Query()
	for _, key := range []string{"state", "nonce", "code_challenge", "client_id", "redirect_uri"} {
		if q.Get(key) == "" {
			t.Fatalf("authorization redirect missing %s: %s", key, loc.String())
		}
	}
	if q.Get("code_challenge_method") != "S256" || q.Get("response_type") != "code" {
		t.Fatalf("unexpected authorization query: %s", loc.RawQuery)
	}

	// Plaintext state must not be persisted; only its SHA-256 hash is stored.
	state := q.Get("state")
	var plainCount, hashCount int
	_ = st.DB().QueryRowContext(context.Background(), `SELECT COUNT(*) FROM oidc_states WHERE state_hash=?`, state).Scan(&plainCount)
	_ = st.DB().QueryRowContext(context.Background(), `SELECT COUNT(*) FROM oidc_states WHERE state_hash=?`, authn.HashToken(state)).Scan(&hashCount)
	if plainCount != 0 || hashCount != 1 {
		t.Fatalf("expected hashed state in DB only: plain=%d hash=%d", plainCount, hashCount)
	}
}

func TestOIDCStateSharedAcrossInstancesAndSingleUse(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "shared-oidc.db")
	stA := newOIDCTestStore(t, dbPath)
	stB := newOIDCTestStore(t, dbPath)

	cfg := OIDCLoginConfig{
		ClientID: "bastion-client", AuthURL: "https://idp.example.com/authorize", TokenURL: "https://idp.example.com/token",
		Issuer: "https://idp.example.com",
	}
	hA := NewHandler(stA, nil, nil, nil, nil)
	hA.SetOIDCLogin(cfg)

	rec := httptest.NewRecorder()
	hA.handleOIDCStart(rec, httptest.NewRequest(http.MethodGet, "http://bastion.example.com/auth/oidc/start", nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("start status = %d, body=%s", rec.Code, rec.Body.String())
	}
	loc, _ := url.Parse(rec.Header().Get("Location"))
	state := loc.Query().Get("state")

	// Instance B consumes the state created by Instance A.
	now := time.Now().UTC()
	got, err := stB.ConsumeOIDCState(ctx, authn.HashToken(state), now)
	if err != nil || got == nil || got.Nonce != loc.Query().Get("nonce") {
		t.Fatalf("cross-instance ConsumeOIDCState = (%+v, %v)", got, err)
	}
	// Replay must fail.
	if replay, err := stB.ConsumeOIDCState(ctx, authn.HashToken(state), now); err != nil || replay != nil {
		t.Fatalf("replayed ConsumeOIDCState = (%+v, %v), want nil", replay, err)
	}

	// Expired state cannot be consumed.
	_ = stA.PutOIDCState(ctx, store.OIDCStateRecord{
		StateHash: authn.HashToken("expired-state"), Nonce: "n", Verifier: "v", RedirectURI: "r",
		CreatedAt: now.Add(-15 * time.Minute), ExpiresAt: now.Add(-time.Minute),
	})
	if exp, err := stB.ConsumeOIDCState(ctx, authn.HashToken("expired-state"), now); err != nil || exp != nil {
		t.Fatalf("expired ConsumeOIDCState = (%+v, %v), want nil", exp, err)
	}
}

func TestOIDCCallbackRejectsUnknownState(t *testing.T) {
	st := newOIDCTestStore(t, ":memory:")
	h := NewHandler(st, nil, nil, nil, nil)
	h.SetOIDCLogin(OIDCLoginConfig{ClientID: "bastion-client", AuthURL: "https://idp.example.com/authorize", TokenURL: "https://idp.example.com/token"})
	rec := httptest.NewRecorder()
	h.handleOIDCCallback(rec, httptest.NewRequest(http.MethodGet, "/auth/oidc/callback?state=missing&code=abc", nil))
	if rec.Code != http.StatusFound || !strings.Contains(rec.Header().Get("Location"), "login_error=") {
		t.Fatalf("callback response = %d %s", rec.Code, rec.Header().Get("Location"))
	}
}

func TestOIDCRoleMapping(t *testing.T) {
	roles := oidcRoles([]string{"bastion-admins", "reviewer", "unknown"}, map[string]string{"bastion-admins": "platform-admin"}, nil)
	if len(roles) != 2 || roles[0] != "platform-admin" || roles[1] != "reviewer" {
		t.Fatalf("roles = %v", roles)
	}
	validated := oidcRoles([]string{"bad-group", "custom-ops"}, map[string]string{"bad-group": "nonexistent"}, map[string]bool{"viewer": true, "custom-ops": true})
	if len(validated) != 1 || validated[0] != "custom-ops" {
		t.Fatalf("validated roles = %v", validated)
	}
	if got := oidcRoles(nil, nil, nil); len(got) != 1 || got[0] != "viewer" {
		t.Fatalf("default roles = %v", got)
	}
	if got := claimStrings([]any{"a", "b"}); len(got) != 2 || got[1] != "b" {
		t.Fatalf("claimStrings = %v", got)
	}
}
