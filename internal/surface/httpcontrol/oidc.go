package httpcontrol

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
)

// OIDCLoginConfig configures the browser authorization-code flow. The flow is
// separate from the OBO verifier: the login audience is the client ID, while
// OBO tokens may carry a different audience.
type OIDCLoginConfig struct {
	ClientID     string
	ClientSecret string
	AuthURL      string
	TokenURL     string
	RedirectURL  string
	Scopes       string
	Issuer       string
	JWKSURL      string
	DeptClaim    string
	RegionClaim  string
	GroupClaim   string
	GroupRoles   map[string]string
	HTTPClient   *http.Client
}

type oidcEndpoints struct {
	AuthorizationEndpoint string `json:"authorization_endpoint"`
	TokenEndpoint         string `json:"token_endpoint"`
	JWKSURI               string `json:"jwks_uri"`
	Issuer                string `json:"issuer"`
}

type oidcLoginState struct {
	mu        sync.Mutex
	cfg       OIDCLoginConfig
	endpoints *oidcEndpoints
	verifier  *guardrails.OIDCVerifier
}

func newOIDCLoginState() *oidcLoginState {
	return &oidcLoginState{}
}

func (h *Handler) SetOIDCLogin(cfg OIDCLoginConfig) {
	if h.oidc == nil {
		h.oidc = newOIDCLoginState()
	}
	if strings.TrimSpace(cfg.Scopes) == "" {
		cfg.Scopes = "openid profile email"
	}
	if strings.TrimSpace(cfg.GroupClaim) == "" {
		cfg.GroupClaim = "groups"
	}
	if strings.TrimSpace(cfg.DeptClaim) == "" {
		cfg.DeptClaim = "department"
	}
	if strings.TrimSpace(cfg.RegionClaim) == "" {
		cfg.RegionClaim = "region"
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 10 * time.Second}
	}
	h.oidc.mu.Lock()
	h.oidc.cfg = cfg
	h.oidc.endpoints = nil
	h.oidc.verifier = nil
	h.oidc.mu.Unlock()
}

func (s *oidcLoginState) enabled() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return strings.TrimSpace(s.cfg.ClientID) != ""
}

func (h *Handler) handleOIDCConfig(w http.ResponseWriter, _ *http.Request) {
	enabled := h.oidc != nil && h.oidc.enabled()
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"enabled": enabled, "loginUrl": "/auth/oidc/start"})
}

func (h *Handler) handleOIDCStart(w http.ResponseWriter, r *http.Request) {
	if h.oidc == nil || !h.oidc.enabled() {
		httpx.WriteError(w, r, berr.New(berr.CodeNotFound, "OIDC login is not configured"))
		return
	}
	if h.loginLimiter != nil {
		clientIP := httpx.ExtractClientIP(r, h.trustProxy)
		if err := h.loginLimiter.Allow(r.Context(), "oidcstart:"+clientIP, 30); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
	}
	endpoints, err := h.oidc.discover(r.Context())
	if err != nil {
		httpx.WriteError(w, r, berr.New(berr.CodeExecutionFailed, "OIDC discovery failed"))
		return
	}
	state, err := randomOIDCToken()
	if err != nil {
		httpx.WriteError(w, r, berr.New(berr.CodeExecutionFailed, "Generate OIDC state"))
		return
	}
	nonce, err := randomOIDCToken()
	if err != nil {
		httpx.WriteError(w, r, berr.New(berr.CodeExecutionFailed, "Generate OIDC nonce"))
		return
	}
	verifier, err := randomOIDCToken()
	if err != nil {
		httpx.WriteError(w, r, berr.New(berr.CodeExecutionFailed, "Generate PKCE verifier"))
		return
	}
	redirectURI := h.oidcRedirectURI(r)
	challengeBytes := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(challengeBytes[:])

	if h.store == nil {
		httpx.WriteError(w, r, berr.New(berr.CodeExecutionFailed, "OIDC state store unavailable"))
		return
	}
	now := time.Now().UTC()
	if err := h.store.PutOIDCState(r.Context(), store.OIDCStateRecord{
		StateHash:   authn.HashToken(state),
		Nonce:       nonce,
		Verifier:    verifier,
		RedirectURI: redirectURI,
		CreatedAt:   now,
		ExpiresAt:   now.Add(10 * time.Minute),
	}); err != nil {
		httpx.WriteError(w, r, berr.New(berr.CodeExecutionFailed, "Persist OIDC state"))
		return
	}
	h.oidc.mu.Lock()
	cfg := h.oidc.cfg
	h.oidc.mu.Unlock()

	authURL, err := url.Parse(endpoints.AuthorizationEndpoint)
	if err != nil || authURL.Host == "" {
		httpx.WriteError(w, r, berr.New(berr.CodeExecutionFailed, "OIDC authorization endpoint is invalid"))
		return
	}
	q := authURL.Query()
	q.Set("client_id", cfg.ClientID)
	q.Set("response_type", "code")
	q.Set("redirect_uri", redirectURI)
	q.Set("scope", cfg.Scopes)
	q.Set("state", state)
	q.Set("nonce", nonce)
	q.Set("code_challenge", challenge)
	q.Set("code_challenge_method", "S256")
	authURL.RawQuery = q.Encode()
	http.Redirect(w, r, authURL.String(), http.StatusFound)
}

func (h *Handler) handleOIDCCallback(w http.ResponseWriter, r *http.Request) {
	if h.oidc == nil || !h.oidc.enabled() {
		h.oidcFail(w, r, "OIDC login is not configured")
		return
	}
	if h.loginLimiter != nil {
		clientIP := httpx.ExtractClientIP(r, h.trustProxy)
		if err := h.loginLimiter.Allow(r.Context(), "oidccallback:"+clientIP, 30); err != nil {
			h.oidcFail(w, r, "Too many sign-in attempts; please retry shortly")
			return
		}
	}
	if r.URL.Query().Get("error") != "" {
		h.oidcFail(w, r, "The identity provider rejected the sign-in")
		return
	}
	stateKey := strings.TrimSpace(r.URL.Query().Get("state"))
	code := strings.TrimSpace(r.URL.Query().Get("code"))
	if stateKey == "" || code == "" {
		h.oidcFail(w, r, "The sign-in response is missing state or code")
		return
	}
	if h.store == nil {
		h.oidcFail(w, r, "The sign-in state store is unavailable")
		return
	}
	now := time.Now().UTC()
	state, err := h.store.ConsumeOIDCState(r.Context(), authn.HashToken(stateKey), now)
	if err != nil || state == nil {
		h.oidcFail(w, r, "The sign-in state is invalid or expired")
		return
	}
	h.oidc.mu.Lock()
	cfg := h.oidc.cfg
	h.oidc.mu.Unlock()
	endpoints, err := h.oidc.discover(r.Context())
	if err != nil {
		h.oidcFail(w, r, "OIDC discovery failed")
		return
	}
	token, err := h.oidc.exchangeCode(r.Context(), endpoints, cfg, code, state)
	if err != nil {
		h.oidcFail(w, r, "The token exchange failed")
		return
	}
	verifier, err := h.oidc.verifierFor(endpoints)
	if err != nil {
		h.oidcFail(w, r, "OIDC verification is not configured")
		return
	}
	claims, err := verifier.VerifyClaims(r.Context(), token)
	if err != nil {
		h.oidcFail(w, r, "The identity token is invalid")
		return
	}
	if nonce, _ := claims["nonce"].(string); nonce == "" || nonce != state.Nonce {
		h.oidcFail(w, r, "The identity token nonce does not match")
		return
	}
	sub, _ := claims["sub"].(string)
	if strings.TrimSpace(sub) == "" {
		h.oidcFail(w, r, "The identity token has no subject")
		return
	}
	accID := oidcAccountID(cfg.Issuer, sub)
	existing, err := h.store.GetAccount(r.Context(), accID)
	if err != nil {
		h.oidcFail(w, r, "The account lookup failed")
		return
	}
	if existing != nil && !existing.IsActiveHuman() {
		h.oidcFail(w, r, "This account is disabled")
		return
	}
	groups := claimStrings(claims[cfg.GroupClaim])
	validRoles, _ := h.validRoleSet(r.Context())
	roles := oidcRoles(groups, cfg.GroupRoles, validRoles)
	name := firstClaimString(claims, "name", "email", "preferred_username")
	if name == "" {
		name = sub
	}
	acc := store.AccountRecord{
		ID: accID, Name: name, Kind: store.KindHuman, Roles: roles, Status: store.StatusActive,
		Department: claimString(claims, cfg.DeptClaim), Region: claimString(claims, cfg.RegionClaim),
	}
	if len(groups) > 0 {
		acc.Team = groups[0]
	}
	if existing != nil {
		acc.Status = existing.Status
	}
	if err := h.store.UpsertAccount(r.Context(), acc); err != nil {
		h.oidcFail(w, r, "The account could not be saved")
		return
	}
	sessID, csrf := ids.New("sess_", 16), ids.Hex(16)
	if err := h.store.CreateSession(r.Context(), store.SessionRecord{ID: sessID, AccountID: accID, CSRFToken: csrf, ExpiresAt: now.Add(12 * time.Hour)}); err != nil {
		h.oidcFail(w, r, "The session could not be created")
		return
	}
	httpx.SetSessionCookie(w, r, sessionCookieName, sessID, 12*3600, h.trustProxy)
	audit.Record(r.Context(), h.store, audit.Event{ActorID: accID, Action: "auth.oidc_login", ResourceType: "session", ResourceID: sessID, Summary: "User signed in through OIDC"})
	http.Redirect(w, r, "/overview", http.StatusFound)
}

func (h *Handler) oidcFail(w http.ResponseWriter, r *http.Request, message string) {
	http.Redirect(w, r, "/?login_error="+url.QueryEscape(message), http.StatusFound)
}

func (h *Handler) oidcRedirectURI(r *http.Request) string {
	if h.oidc != nil {
		h.oidc.mu.Lock()
		configured := strings.TrimSpace(h.oidc.cfg.RedirectURL)
		h.oidc.mu.Unlock()
		if configured != "" {
			return configured
		}
	}
	return httpx.RequestOrigin(r, h.trustProxy) + "/auth/oidc/callback"
}

func (s *oidcLoginState) discover(ctx context.Context) (*oidcEndpoints, error) {
	s.mu.Lock()
	if s.endpoints != nil {
		out := *s.endpoints
		s.mu.Unlock()
		return &out, nil
	}
	cfg := s.cfg
	s.mu.Unlock()

	if strings.TrimSpace(cfg.AuthURL) != "" && strings.TrimSpace(cfg.TokenURL) != "" {
		out := &oidcEndpoints{AuthorizationEndpoint: cfg.AuthURL, TokenEndpoint: cfg.TokenURL, JWKSURI: cfg.JWKSURL, Issuer: cfg.Issuer}
		s.mu.Lock()
		s.endpoints = out
		s.mu.Unlock()
		return out, nil
	}
	issuer := strings.TrimRight(strings.TrimSpace(cfg.Issuer), "/")
	if issuer == "" {
		return nil, fmt.Errorf("OIDC issuer is required")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, issuer+"/.well-known/openid-configuration", nil)
	if err != nil {
		return nil, err
	}
	resp, err := cfg.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("OIDC discovery returned HTTP %d", resp.StatusCode)
	}
	var out oidcEndpoints
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out); err != nil {
		return nil, err
	}
	if out.AuthorizationEndpoint == "" || out.TokenEndpoint == "" {
		return nil, fmt.Errorf("OIDC discovery is missing endpoints")
	}
	if out.Issuer != "" && strings.TrimRight(out.Issuer, "/") != issuer {
		return nil, fmt.Errorf("OIDC discovery issuer mismatch")
	}
	s.mu.Lock()
	s.endpoints = &out
	s.mu.Unlock()
	return &out, nil
}

func (s *oidcLoginState) exchangeCode(ctx context.Context, endpoints *oidcEndpoints, cfg OIDCLoginConfig, code string, state *store.OIDCStateRecord) (string, error) {
	form := url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {state.RedirectURI},
		"client_id":     {cfg.ClientID},
		"code_verifier": {state.Verifier},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoints.TokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if cfg.ClientSecret != "" {
		req.SetBasicAuth(cfg.ClientID, cfg.ClientSecret)
	}
	resp, err := cfg.HTTPClient.Do(req)
	if err != nil {
		return "", err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("token endpoint returned HTTP %d", resp.StatusCode)
	}
	var payload struct {
		IDToken string `json:"id_token"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&payload); err != nil {
		return "", err
	}
	if strings.TrimSpace(payload.IDToken) == "" {
		return "", fmt.Errorf("token endpoint returned no id_token")
	}
	return payload.IDToken, nil
}

func (s *oidcLoginState) verifierFor(endpoints *oidcEndpoints) (*guardrails.OIDCVerifier, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.verifier != nil {
		return s.verifier, nil
	}
	jwks := strings.TrimSpace(s.cfg.JWKSURL)
	if jwks == "" {
		jwks = strings.TrimSpace(endpoints.JWKSURI)
	}
	if jwks == "" {
		return nil, fmt.Errorf("OIDC JWKS URL is not configured")
	}
	s.verifier = guardrails.NewOIDCVerifier(guardrails.OIDCConfig{
		JWKSURL: jwks, Issuer: s.cfg.Issuer, Audience: s.cfg.ClientID,
		DeptClaim: s.cfg.DeptClaim, RegionClaim: s.cfg.RegionClaim, HTTPClient: s.cfg.HTTPClient,
	})
	if s.verifier == nil {
		return nil, fmt.Errorf("OIDC verifier is unavailable")
	}
	return s.verifier, nil
}

func randomOIDCToken() (string, error) {
	return ids.Hex(32), nil
}

func oidcAccountID(issuer, sub string) string {
	sum := sha256.Sum256([]byte(strings.TrimRight(issuer, "/") + "\x00" + sub))
	return "oidc_" + hex.EncodeToString(sum[:16])
}

func claimString(claims map[string]any, key string) string {
	value, _ := claims[key].(string)
	return strings.TrimSpace(value)
}

func firstClaimString(claims map[string]any, keys ...string) string {
	for _, key := range keys {
		if value := claimString(claims, key); value != "" {
			return value
		}
	}
	return ""
}

func claimStrings(value any) []string {
	switch v := value.(type) {
	case []any:
		out := make([]string, 0, len(v))
		for _, item := range v {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
		return out
	case []string:
		out := make([]string, 0, len(v))
		for _, item := range v {
			if strings.TrimSpace(item) != "" {
				out = append(out, strings.TrimSpace(item))
			}
		}
		return out
	case string:
		return strings.FieldsFunc(v, func(r rune) bool { return r == ',' || r == ' ' || r == ';' })
	default:
		return nil
	}
}

var oidcKnownRoles = map[string]bool{
	"viewer": true, "author": true, "developer-owner": true, "reviewer": true,
	"api-admin": true, "platform-admin": true, "admin": true,
}

func oidcRoles(groups []string, mapping map[string]string, validRoles map[string]bool) []string {
	seen := map[string]bool{}
	out := make([]string, 0, 4)
	add := func(role string) {
		role = strings.TrimSpace(role)
		if role == "" || seen[role] {
			return
		}
		if len(validRoles) > 0 && !validRoles[role] {
			return
		}
		seen[role] = true
		out = append(out, role)
	}
	for _, group := range groups {
		if mapped := strings.TrimSpace(mapping[group]); mapped != "" {
			add(mapped)
		} else {
			lower := strings.ToLower(group)
			if len(validRoles) > 0 {
				if validRoles[lower] {
					add(lower)
				}
			} else if oidcKnownRoles[lower] {
				add(lower)
			}
		}
	}
	if len(out) == 0 {
		seen["viewer"] = true
		out = append(out, "viewer")
	}
	return out
}
