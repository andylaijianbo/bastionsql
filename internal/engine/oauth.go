package engine

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"sort"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/allowlist"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// OAuthGrant is the signed payload carried by a short-lived OAuth access
// token. Tokens are HMAC-signed with a dedicated OAuth signing key derived
// from the master key (domain-separated from the params/keyset-cursor key) so
// every control and data plane replica sharing the master key verifies them
// without a shared token table, and key rotation accepts the previous key.
type OAuthGrant struct {
	TokenID    string   `json:"jti,omitempty"`
	ConsumerID string   `json:"sub"`
	ClientID   string   `json:"client_id"`
	ActorID    string   `json:"actor_id,omitempty"`
	Audience   string   `json:"aud,omitempty"`
	Scopes     []string `json:"scope,omitempty"`
	IssuedAt   int64    `json:"iat"`
	ExpiresAt  int64    `json:"exp"`
}

// IssueOAuthToken mints a signed access token for a consumer. ttl is capped at
// 24 hours and defaults to one hour.
func (s *ExecutionService) IssueOAuthToken(consumerID, clientID string, scopes []string, ttl time.Duration) (string, int, error) {
	return s.IssueOAuthTokenForActor(consumerID, clientID, "", scopes, ttl, "")
}

// IssueOAuthTokenWithAudience mints a signed access token for a consumer bound
// to an optional RFC 8707 resource audience claim.
func (s *ExecutionService) IssueOAuthTokenWithAudience(consumerID, clientID string, scopes []string, ttl time.Duration, audience string) (string, int, error) {
	return s.IssueOAuthTokenForActor(consumerID, clientID, "", scopes, ttl, audience)
}

// IssueOAuthTokenForActor mints a signed access token for a consumer bound to
// an optional authorizing actor ID and RFC 8707 resource audience claim.
func (s *ExecutionService) IssueOAuthTokenForActor(consumerID, clientID, actorID string, scopes []string, ttl time.Duration, audience string) (string, int, error) {
	if strings.TrimSpace(consumerID) == "" {
		return "", 0, berr.New(berr.CodeValidationFailed, "consumer id is required")
	}
	if ttl <= 0 {
		ttl = time.Hour
	}
	if ttl > 24*time.Hour {
		ttl = 24 * time.Hour
	}
	now := time.Now().UTC()
	aud := normalizeOAuthAudience(audience)
	grant := OAuthGrant{
		TokenID:    ids.New("tok_", 12),
		ConsumerID: consumerID,
		ClientID:   clientID,
		ActorID:    strings.TrimSpace(actorID),
		Audience:   aud,
		Scopes:     normalizeScopes(scopes),
		IssuedAt:   now.Unix(),
		ExpiresAt:  now.Add(ttl).Unix(),
	}
	payload, err := json.Marshal(grant)
	if err != nil {
		return "", 0, berr.Internal(berr.CodeExecutionFailed, "Encode OAuth token", err)
	}
	encoded := base64.RawURLEncoding.EncodeToString(payload)
	return authn.OAuthTokenPrefix + encoded + "." + oauthTokenSignature(s.oauthSignKey, encoded), int(ttl.Seconds()), nil
}

// deriveOAuthSigningSubkey domain-separates the OAuth token signing key from
// the param/keyset-cursor HMAC key even when a caller only supplies one key.
func deriveOAuthSigningSubkey(key []byte) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte("bastionsql:oauth-signing:v2"))
	return mac.Sum(nil)
}

func oauthTokenSignature(key []byte, encodedPayload string) string {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(encodedPayload))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// SetOAuthSigningKeys installs the active OAuth token signing key and optional
// previous keys accepted only for verification during master-key rotation.
// Call before serving requests.
func (s *ExecutionService) SetOAuthSigningKeys(active []byte, previous ...[]byte) {
	if len(active) == 0 {
		return
	}
	keys := make([][]byte, 0, 1+len(previous))
	keys = append(keys, append([]byte(nil), active...))
	for _, p := range previous {
		if len(p) > 0 {
			keys = append(keys, append([]byte(nil), p...))
		}
	}
	s.oauthSignKey = keys[0]
	s.oauthVerifyKeys = keys
}

// VerifyOAuthToken validates the signature and expiry and returns the grant.
func (s *ExecutionService) VerifyOAuthToken(raw string) (*OAuthGrant, error) {
	return s.VerifyOAuthTokenForAudience(raw, "")
}

// VerifyOAuthTokenForAudience validates the signature, expiry, and (when
// expectedAud is non-empty) the RFC 8707 audience claim.
func (s *ExecutionService) VerifyOAuthTokenForAudience(raw, expectedAud string) (*OAuthGrant, error) {
	tok := strings.TrimSpace(raw)
	if !authn.IsOAuthToken(tok) {
		return nil, berr.New(berr.CodeUnauthenticated, "Invalid OAuth token prefix")
	}
	rest := strings.TrimPrefix(tok, authn.OAuthTokenPrefix)
	parts := strings.Split(rest, ".")
	if len(parts) != 2 {
		return nil, berr.New(berr.CodeUnauthenticated, "Invalid OAuth token format")
	}
	got, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || !s.oauthSignatureValid(parts[0], got) {
		return nil, berr.New(berr.CodeUnauthenticated, "Invalid OAuth token signature")
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, berr.New(berr.CodeUnauthenticated, "Invalid OAuth token payload")
	}
	var grant OAuthGrant
	if err := json.Unmarshal(payload, &grant); err != nil {
		return nil, berr.New(berr.CodeUnauthenticated, "Invalid OAuth token payload")
	}
	if grant.ConsumerID == "" || grant.ExpiresAt <= time.Now().UTC().Unix() {
		return nil, berr.New(berr.CodeUnauthenticated, "OAuth token is expired or incomplete")
	}
	if wantAud := normalizeOAuthAudience(expectedAud); wantAud != "" {
		if normalizeOAuthAudience(grant.Audience) != wantAud {
			return nil, berr.New(berr.CodeUnauthenticated, "OAuth token audience mismatch")
		}
	}
	return &grant, nil
}

// oauthSignatureValid checks the signature against every configured
// verification key (active plus rotation predecessors) without short-circuiting
// key count on the first match.
func (s *ExecutionService) oauthSignatureValid(encodedPayload string, got []byte) bool {
	valid := false
	for _, key := range s.oauthVerifyKeys {
		mac := hmac.New(sha256.New, key)
		_, _ = mac.Write([]byte(encodedPayload))
		if hmac.Equal(mac.Sum(nil), got) {
			valid = true
		}
	}
	return valid
}

func normalizeOAuthAudience(raw string) string {
	return strings.TrimRight(strings.TrimSpace(raw), "/")
}

// audienceAccepted reports whether a token audience is acceptable at this
// resource server. Since 2.0 every OAuth token must carry an RFC 8707 audience:
// audience-less tokens are rejected whenever an accepted list is supplied
// (resource-server requests). A nil accepted list skips the check (internal
// non-resource-server callers).
func audienceAccepted(aud string, accepted []string) bool {
	if accepted == nil {
		return true
	}
	aud = normalizeOAuthAudience(aud)
	if aud == "" {
		return false
	}
	for _, a := range accepted {
		if strings.EqualFold(normalizeOAuthAudience(a), aud) {
			return true
		}
	}
	return false
}

func (s *ExecutionService) AuthenticateConsumerWithScopes(ctx context.Context, raw string) (*store.ConsumerRecord, []string, error) {
	return s.authenticateConsumer(ctx, raw, nil)
}

func (s *ExecutionService) authenticateConsumer(ctx context.Context, raw string, audiences []string) (*store.ConsumerRecord, []string, error) {
	tok := strings.TrimSpace(raw)
	if authn.IsOAuthToken(tok) {
		grant, err := s.VerifyOAuthToken(tok)
		if err != nil {
			return nil, nil, err
		}
		if !audienceAccepted(grant.Audience, audiences) {
			return nil, nil, berr.New(berr.CodeUnauthenticated, "OAuth token audience does not match this resource server")
		}
		if s.store != nil && grant.TokenID != "" {
			revoked, rerr := s.store.IsOAuthAccessTokenRevoked(ctx, grant.TokenID, time.Now().UTC())
			if rerr != nil {
				return nil, nil, berr.Internal(berr.CodeExecutionFailed, "Check OAuth token revocation", rerr)
			}
			if revoked {
				return nil, nil, berr.New(berr.CodeUnauthenticated, "OAuth token has been revoked")
			}
		}
		cons, err := s.catalog.getConsumerByIDCached(ctx, grant.ConsumerID)
		if err != nil {
			return nil, nil, berr.Internal(berr.CodeExecutionFailed, "Load OAuth consumer", err)
		}
		if cons == nil || cons.RevokedAt != nil || !strings.EqualFold(cons.Status, store.StatusActive) {
			return nil, nil, berr.New(berr.CodeUnauthenticated, "OAuth consumer is disabled or revoked")
		}
		if grant.ActorID != "" {
			acc, err := s.catalog.getAccountCached(ctx, grant.ActorID)
			if err != nil {
				return nil, nil, berr.Internal(berr.CodeExecutionFailed, "Load OAuth actor account", err)
			}
			if acc == nil || !acc.IsActive() || (acc.TokensRevokedBefore != nil && grant.IssuedAt <= acc.TokensRevokedBefore.Unix()) {
				return nil, nil, berr.New(berr.CodeUnauthenticated, "OAuth authorizing account is disabled or revoked")
			}
		}
		return cons, grant.Scopes, nil
	}
	cons, err := s.AuthenticateConsumer(ctx, tok)
	return cons, nil, err
}

func (s *ExecutionService) AuthorizeConsumerWithScopes(ctx context.Context, raw, clientIP string) (*store.ConsumerRecord, []string, error) {
	return s.AuthorizeConsumerForResource(ctx, raw, clientIP, nil)
}

// AuthorizeConsumerForResource authenticates a consumer credential, enforces
// the RFC 8707 audience of OAuth tokens against the resource identifiers this
// server answers to, and checks the consumer's IP allowlist.
func (s *ExecutionService) AuthorizeConsumerForResource(ctx context.Context, raw, clientIP string, audiences []string) (*store.ConsumerRecord, []string, error) {
	cons, scopes, err := s.authenticateConsumer(ctx, raw, audiences)
	if err != nil {
		return nil, nil, err
	}
	if err := allowlist.Check(clientIP, cons.AllowedCIDRs); err != nil {
		return cons, scopes, err
	}
	return cons, scopes, nil
}

// ConsumerScopes lists the API/environment scopes currently granted to a
// consumer. Client-credentials requests can only narrow this set.
func (s *ExecutionService) ConsumerScopes(ctx context.Context, consumerID string) ([]string, error) {
	bindings, err := s.store.ListBindings(ctx, store.BindingFilter{ConsumerID: consumerID})
	if err != nil {
		return nil, berr.Internal(berr.CodeExecutionFailed, "List consumer bindings", err)
	}
	out := make([]string, 0, len(bindings))
	for _, binding := range bindings {
		if binding.RevokedAt != nil || !binding.ActiveAt(time.Now()) {
			continue
		}
		out = append(out, "api:"+binding.APIID+":"+binding.Environment)
	}
	if len(out) == 0 {
		return []string{"none"}, nil
	}
	return normalizeScopes(out), nil
}

// ScopeAllows reports whether a token may invoke an API. An empty scope set is
// the legacy static-token behavior and allows every binding.
func ScopeAllows(scopes []string, apiID, env, sideEffect string) bool {
	if len(scopes) == 0 {
		return true
	}
	return NewScopeMatcher(scopes).Allows(apiID, env, sideEffect)
}

// ScopeMatcher evaluates ScopeAllows for one token's scopes against many
// APIs, normalizing the scopes once instead of per API.
type ScopeMatcher struct {
	any, all bool
	set      map[string]struct{}
}

// NewScopeMatcher prepares scopes for repeated Allows calls.
func NewScopeMatcher(scopes []string) ScopeMatcher {
	if len(scopes) == 0 {
		return ScopeMatcher{any: true}
	}
	m := ScopeMatcher{set: make(map[string]struct{}, len(scopes))}
	for _, raw := range scopes {
		scope := strings.ToLower(strings.TrimSpace(raw))
		if scope == "*" {
			m.all = true
		}
		m.set[scope] = struct{}{}
	}
	return m
}

// Allows is ScopeAllows(scopes, apiID, env, sideEffect) for the matcher's
// scopes: "*", "api:<id>", "api:<id>:<env>" or "api:<id>:<env>:<read|write>",
// compared case-insensitively.
func (m ScopeMatcher) Allows(apiID, env, sideEffect string) bool {
	if m.any || m.all {
		return true
	}
	verb := "read"
	if !strings.EqualFold(sideEffect, "read") {
		verb = "write"
	}
	key := "api:" + strings.ToLower(apiID)
	if _, ok := m.set[key]; ok {
		return true
	}
	key += ":" + strings.ToLower(env)
	if _, ok := m.set[key]; ok {
		return true
	}
	_, ok := m.set[key+":"+verb]
	return ok
}

func normalizeScopes(scopes []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(scopes))
	for _, raw := range scopes {
		for _, part := range strings.Fields(raw) {
			scope := strings.TrimSpace(part)
			if scope == "" || seen[scope] {
				continue
			}
			seen[scope] = true
			out = append(out, scope)
		}
	}
	sort.Strings(out)
	return out
}
