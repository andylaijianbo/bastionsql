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
	"strings"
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

	// Reject an expired token. TestOIDCVerifierRejectsInvalidTokens covers the
	// other claim and signature checks.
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

// Each case is validly signed (unless the case is about the signature) and
// otherwise well-formed, so the rejection must come from the named check. The
// error message is asserted so a case cannot pass by failing for an
// unrelated reason.
func TestOIDCVerifierRejectsInvalidTokens(t *testing.T) {
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	other, err := rsa.GenerateKey(rand.Reader, 2048)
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
	verifier := NewOIDCVerifier(OIDCConfig{JWKSURL: srv.URL, Issuer: "https://idp.example.com", Audience: "bastionsql-api"})

	header := map[string]any{"alg": "RS256", "kid": "k-1"}
	valid := func() map[string]any {
		return map[string]any{
			"sub": "u1", "iss": "https://idp.example.com", "aud": "bastionsql-api",
			"exp": time.Now().UTC().Add(5 * time.Minute).Unix(),
		}
	}
	with := func(mut func(map[string]any)) string {
		c := valid()
		mut(c)
		return signTestJWT(t, priv, header, c)
	}
	if _, err := verifier.VerifyToken(context.Background(), with(func(map[string]any) {})); err != nil {
		t.Fatalf("baseline token rejected: %v", err)
	}
	encode := func(v any) string {
		b, _ := json.Marshal(v)
		return base64.RawURLEncoding.EncodeToString(b)
	}
	good := with(func(map[string]any) {})
	parts := strings.Split(good, ".")
	tamperedClaims := valid()
	tamperedClaims["sub"] = "admin"

	cases := []struct{ name, token, want string }{
		{"wrong issuer", with(func(c map[string]any) { c["iss"] = "https://evil.example.com" }), "issuer mismatch"},
		{"missing issuer", with(func(c map[string]any) { delete(c, "iss") }), "issuer mismatch"},
		{"wrong audience", with(func(c map[string]any) { c["aud"] = "other-api" }), "audience mismatch"},
		{"audience list without ours", with(func(c map[string]any) { c["aud"] = []string{"a", "b"} }), "audience mismatch"},
		{"missing audience", with(func(c map[string]any) { delete(c, "aud") }), "audience mismatch"},
		{"missing exp", with(func(c map[string]any) { delete(c, "exp") }), "missing exp"},
		{"not yet valid", with(func(c map[string]any) { c["nbf"] = time.Now().UTC().Add(10 * time.Minute).Unix() }), "not valid yet"},
		{"missing sub", with(func(c map[string]any) { delete(c, "sub") }), "missing sub"},
		{"alg none with valid claims", encode(map[string]any{"alg": "none", "kid": "k-1"}) + "." + encode(valid()) + ".", "algorithm"},
		{"alg None mixed case", encode(map[string]any{"alg": "None", "kid": "k-1"}) + "." + encode(valid()) + "." + parts[2], "algorithm"},
		{"tampered payload", parts[0] + "." + encode(tamperedClaims) + "." + parts[2], "signature verification failed"},
		{"signed by another key", signTestJWT(t, other, header, valid()), "signature verification failed"},
		{"HS256 alg confusion", encode(map[string]any{"alg": "HS256", "kid": "k-1"}) + "." + parts[1] + "." + parts[2], "signature verification failed"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := verifier.VerifyToken(context.Background(), tc.token)
			if err == nil {
				t.Fatal("token accepted")
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("rejected for the wrong reason: %v (want %q)", err, tc.want)
			}
		})
	}
}
