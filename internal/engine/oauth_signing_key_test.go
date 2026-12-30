package engine

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
)

func tokenPayloadAndSig(t *testing.T, tok string) (string, string) {
	t.Helper()
	rest := strings.TrimPrefix(tok, authn.OAuthTokenPrefix)
	parts := strings.Split(rest, ".")
	if len(parts) != 2 {
		t.Fatalf("unexpected token format: %q", tok)
	}
	return parts[0], parts[1]
}

func rawHMACSig(key []byte, payload string) string {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(payload))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func TestOAuthTokenUsesDedicatedSigningKey(t *testing.T) {
	paramKey := []byte("0023456789012345678901234567890123456789abcdef0123456789abcdef")
	svc := NewExecutionService(nil, nil, nil, nil, paramKey)
	tok, _, err := svc.IssueOAuthToken("consumer-1", "client-1", []string{"api:orders:prod"}, time.Hour)
	if err != nil {
		t.Fatalf("IssueOAuthToken: %v", err)
	}
	payload, sig := tokenPayloadAndSig(t, tok)
	if sig == rawHMACSig(paramKey, payload) {
		t.Fatal("OAuth token signature must not use the raw param/keyset-cursor key")
	}
	if want := rawHMACSig(deriveOAuthSigningSubkey(paramKey), payload); sig != want {
		t.Fatal("OAuth token signature does not match domain-separated signing subkey")
	}
	forged := authn.OAuthTokenPrefix + payload + "." + rawHMACSig(paramKey, payload)
	if _, err := svc.VerifyOAuthToken(forged); err == nil {
		t.Fatal("token forged with the raw param key must be rejected")
	}
}

func TestOAuthSigningKeyRotationAcceptsPreviousKey(t *testing.T) {
	oldKey := []byte("old-oauth-signing-key")
	newKey := []byte("new-oauth-signing-key")

	before := NewExecutionService(nil, nil, nil, nil, []byte("irrelevant"))
	before.SetOAuthSigningKeys(oldKey)
	oldTok, _, err := before.IssueOAuthToken("consumer-1", "client-1", []string{"api:orders:prod"}, time.Hour)
	if err != nil {
		t.Fatalf("issue with old key: %v", err)
	}

	rotated := NewExecutionService(nil, nil, nil, nil, []byte("irrelevant"))
	rotated.SetOAuthSigningKeys(newKey, oldKey)
	if _, err := rotated.VerifyOAuthToken(oldTok); err != nil {
		t.Fatalf("rotated service must accept token signed by previous key: %v", err)
	}
	newTok, _, err := rotated.IssueOAuthToken("consumer-1", "client-1", []string{"api:orders:prod"}, time.Hour)
	if err != nil {
		t.Fatalf("issue with new key: %v", err)
	}
	payload, sig := tokenPayloadAndSig(t, newTok)
	if sig != rawHMACSig(newKey, payload) {
		t.Fatal("rotated service must sign new tokens with the active key")
	}

	afterRotation := NewExecutionService(nil, nil, nil, nil, []byte("irrelevant"))
	afterRotation.SetOAuthSigningKeys(newKey)
	if _, err := afterRotation.VerifyOAuthToken(oldTok); err == nil {
		t.Fatal("service without previous key must reject token signed by retired key")
	}
	if _, err := afterRotation.VerifyOAuthToken(newTok); err != nil {
		t.Fatalf("service with active key must accept new token: %v", err)
	}

	// Empty active key is ignored so callers cannot accidentally clear keys.
	noop := NewExecutionService(nil, nil, nil, nil, []byte("irrelevant"))
	noop.SetOAuthSigningKeys(oldKey)
	noop.SetOAuthSigningKeys(nil, newKey)
	if _, err := noop.VerifyOAuthToken(oldTok); err != nil {
		t.Fatalf("empty active key must leave existing verification keys untouched: %v", err)
	}
}
