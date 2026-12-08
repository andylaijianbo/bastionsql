package guardrails

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func signTestJWT(t *testing.T, priv *rsa.PrivateKey, header, claims map[string]any) string {
	t.Helper()
	hb, _ := json.Marshal(header)
	cb, _ := json.Marshal(claims)
	input := base64.RawURLEncoding.EncodeToString(hb) + "." + base64.RawURLEncoding.EncodeToString(cb)
	sum := sha256.Sum256([]byte(input))
	sig, err := rsa.SignPKCS1v15(rand.Reader, priv, crypto.SHA256, sum[:])
	if err != nil {
		t.Fatalf("SignPKCS1v15: %v", err)
	}
	return input + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func TestOIDCVerifierRS256JWKS(t *testing.T) {
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	jwksDoc, _ := json.Marshal(map[string]any{
		"keys": []map[string]any{{
			"kty": "RSA", "kid": "k-1", "use": "sig", "alg": "RS256",
			"n": base64.RawURLEncoding.EncodeToString(priv.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(priv.E)).Bytes()),
		}},
	})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(jwksDoc)
	}))
	defer srv.Close()

	verifier := NewOIDCVerifier(OIDCConfig{
		JWKSURL:     srv.URL,
		Issuer:      "https://idp.example.com",
		Audience:    "bastionsql-api",
		DeptClaim:   "dept",
		RegionClaim: "reg",
	})
	tok := signTestJWT(t, priv, map[string]any{"alg": "RS256", "kid": "k-1"}, map[string]any{
		"sub":  "user-oidc-42",
		"iss":  "https://idp.example.com",
		"aud":  "bastionsql-api",
		"exp":  time.Now().UTC().Add(5 * time.Minute).Unix(),
		"dept": "finance",
		"reg":  "us-west",
	})

	obo, err := verifier.VerifyToken(context.Background(), tok)
	if err != nil || obo.AccountID != "user-oidc-42" || obo.Department != "finance" || obo.Region != "us-west" {
		t.Fatalf("unexpected OBO result: %+v err=%v", obo, err)
	}

	// Reject expired & wrong issuer
	expiredTok := signTestJWT(t, priv, map[string]any{"alg": "RS256", "kid": "k-1"}, map[string]any{
		"sub": "u1", "iss": "https://idp.example.com", "aud": "bastionsql-api", "exp": time.Now().UTC().Add(-2 * time.Minute).Unix(),
	})
	if _, err := verifier.VerifyToken(context.Background(), expiredTok); err == nil {
		t.Fatalf("expected expired token rejection")
	}
	noneTok := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none"}`)) + "." + base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"u1"}`)) + "."
	if _, err := verifier.VerifyToken(context.Background(), noneTok); err == nil {
		t.Fatalf("expected alg=none rejection")
	}
}
