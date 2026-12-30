package guardrails

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

type OIDCConfig struct {
	JWKSURL     string
	Issuer      string
	Audience    string
	DeptClaim   string
	RegionClaim string
	HTTPClient  *http.Client
	CacheTTL    time.Duration
}

type jwkKey struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Use string `json:"use"`
	Alg string `json:"alg"`
	N   string `json:"n"`
	E   string `json:"e"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

type jwksRefreshCall struct {
	done chan struct{}
	err  error
}

type cachedJWTEntry struct {
	ident *OBOIdentity
	expAt int64
}

// OIDCVerifier validates external OIDC RS256/ES256 JWT tokens against a cached JWKS endpoint with zero external JWT dependencies.
type OIDCVerifier struct {
	cfg             OIDCConfig
	client          *http.Client
	mu              sync.RWMutex
	keys            map[string]any
	allKey          []any
	expAt           time.Time
	lastRefreshAt   time.Time
	sfMu            sync.Mutex
	refreshInFlight *jwksRefreshCall
	jwtMu           sync.RWMutex
	jwtCache        map[string]cachedJWTEntry
}

func NewOIDCVerifier(cfg OIDCConfig) *OIDCVerifier {
	if strings.TrimSpace(cfg.JWKSURL) == "" {
		return nil
	}
	if cfg.DeptClaim == "" {
		cfg.DeptClaim = "department"
	}
	if cfg.RegionClaim == "" {
		cfg.RegionClaim = "region"
	}
	if cfg.CacheTTL <= 0 {
		cfg.CacheTTL = 5 * time.Minute
	}
	cl := cfg.HTTPClient
	if cl == nil {
		cl = &http.Client{Timeout: 5 * time.Second}
	}
	return &OIDCVerifier{cfg: cfg, client: cl, keys: make(map[string]any), jwtCache: make(map[string]cachedJWTEntry)}
}

func (v *OIDCVerifier) VerifyToken(ctx context.Context, rawJWT string) (*OBOIdentity, error) {
	trimmed := strings.TrimSpace(rawJWT)
	tokSum := sha256.Sum256([]byte(trimmed))
	tokHash := hex.EncodeToString(tokSum[:])
	nowUnix := time.Now().UTC().Unix()

	v.jwtMu.RLock()
	if ent, ok := v.jwtCache[tokHash]; ok && nowUnix < ent.expAt {
		v.jwtMu.RUnlock()
		cp := *ent.ident
		return &cp, nil
	}
	v.jwtMu.RUnlock()

	claims, err := v.VerifyClaims(ctx, trimmed)
	if err != nil {
		return nil, err
	}
	sub, _ := claims["sub"].(string)
	dept, _ := claims[v.cfg.DeptClaim].(string)
	region, _ := claims[v.cfg.RegionClaim].(string)
	ident := &OBOIdentity{AccountID: sub, Department: strings.TrimSpace(dept), Region: strings.TrimSpace(region)}
	exp, _ := numericClaim(claims["exp"])

	cacheExp := nowUnix + 30
	if exp < cacheExp {
		cacheExp = exp
	}
	if cacheExp > nowUnix {
		v.jwtMu.Lock()
		if len(v.jwtCache) >= 1024 {
			for k, ent := range v.jwtCache {
				if nowUnix >= ent.expAt {
					delete(v.jwtCache, k)
				}
			}
			if len(v.jwtCache) >= 1024 {
				clear(v.jwtCache)
			}
		}
		cp := *ident
		v.jwtCache[tokHash] = cachedJWTEntry{ident: &cp, expAt: cacheExp}
		v.jwtMu.Unlock()
	}
	return ident, nil
}

// VerifyClaims validates the JWT signature and standard claims and returns the
// raw claims map. Login flows use it to read email, groups and nonce claims
// that the OBO identity does not carry.
func (v *OIDCVerifier) VerifyClaims(ctx context.Context, rawJWT string) (map[string]any, error) {
	trimmed := strings.TrimSpace(rawJWT)
	parts := strings.Split(trimmed, ".")
	if len(parts) != 3 {
		return nil, berr.New(berr.CodeOBORequired, "Invalid OIDC JWT format")
	}
	hdrBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, berr.New(berr.CodeOBORequired, "Invalid OIDC JWT header encoding")
	}
	var hdr struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}
	if json.Unmarshal(hdrBytes, &hdr) != nil || hdr.Alg == "" || strings.EqualFold(hdr.Alg, "none") {
		return nil, berr.New(berr.CodeOBORequired, "Unsupported or empty OIDC JWT algorithm")
	}
	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, berr.New(berr.CodeOBORequired, "Invalid OIDC JWT claims encoding")
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, berr.New(berr.CodeOBORequired, "Invalid OIDC JWT signature encoding")
	}

	signingInput := []byte(parts[0] + "." + parts[1])
	pubKeys, err := v.lookupKeys(ctx, hdr.Kid)
	if err != nil {
		slog.Warn("load OIDC JWKS", "error", err)
		return nil, berr.Internal(berr.CodeOBORequired, "OIDC signing keys are unavailable", err)
	}
	verified := false
	for _, pub := range pubKeys {
		if verifyJWSSig(hdr.Alg, signingInput, sig, pub) {
			verified = true
			break
		}
	}
	if !verified {
		return nil, berr.New(berr.CodeOBORequired, "OIDC JWT signature verification failed")
	}

	var claims map[string]any
	if json.Unmarshal(payloadBytes, &claims) != nil {
		return nil, berr.New(berr.CodeOBORequired, "Malformed OIDC JWT claims JSON")
	}
	now := time.Now().UTC().Unix()
	exp, ok := numericClaim(claims["exp"])
	if !ok || now > exp+30 {
		return nil, berr.New(berr.CodeOBORequired, "OIDC JWT token is expired or missing exp claim")
	}
	if nbf, hasNbf := numericClaim(claims["nbf"]); hasNbf && now+30 < nbf {
		return nil, berr.New(berr.CodeOBORequired, "OIDC JWT token is not valid yet")
	}
	if v.cfg.Issuer != "" {
		iss, _ := claims["iss"].(string)
		if iss != v.cfg.Issuer {
			return nil, berr.New(berr.CodeOBORequired, "OIDC JWT issuer mismatch")
		}
	}
	if v.cfg.Audience != "" && !audMatches(claims["aud"], v.cfg.Audience) {
		return nil, berr.New(berr.CodeOBORequired, "OIDC JWT audience mismatch")
	}
	sub, _ := claims["sub"].(string)
	if strings.TrimSpace(sub) == "" {
		return nil, berr.New(berr.CodeOBORequired, "OIDC JWT missing sub claim")
	}
	return claims, nil
}

func (v *OIDCVerifier) lookupKeys(ctx context.Context, kid string) ([]any, error) {
	now := time.Now().UTC()
	v.mu.RLock()
	valid := now.Before(v.expAt) && len(v.allKey) > 0
	recentlyRefreshed := now.Sub(v.lastRefreshAt) < 30*time.Second
	if valid {
		if kid != "" {
			if k, ok := v.keys[kid]; ok {
				v.mu.RUnlock()
				return []any{k}, nil
			}
			if recentlyRefreshed {
				v.mu.RUnlock()
				return nil, fmt.Errorf("signing key %q not found in JWKS (refresh cooldown active)", kid)
			}
		} else {
			out := append([]any(nil), v.allKey...)
			v.mu.RUnlock()
			return out, nil
		}
	}
	v.mu.RUnlock()

	if err := v.refreshJWKSCoalesced(ctx); err != nil {
		return nil, err
	}
	v.mu.RLock()
	defer v.mu.RUnlock()
	if kid != "" {
		if k, ok := v.keys[kid]; ok {
			return []any{k}, nil
		}
		return nil, fmt.Errorf("signing key %q not found in JWKS", kid)
	}
	return append([]any(nil), v.allKey...), nil
}

func (v *OIDCVerifier) refreshJWKSCoalesced(ctx context.Context) error {
	v.sfMu.Lock()
	if call := v.refreshInFlight; call != nil {
		v.sfMu.Unlock()
		select {
		case <-call.done:
			return call.err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	call := &jwksRefreshCall{done: make(chan struct{})}
	v.refreshInFlight = call
	v.sfMu.Unlock()

	go func() {
		defer func() {
			if r := recover(); r != nil {
				call.err = fmt.Errorf("JWKS refresh panic: %v", r)
			}
			v.sfMu.Lock()
			v.refreshInFlight = nil
			v.sfMu.Unlock()
			close(call.done)
		}()
		callCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		call.err = v.refreshJWKS(callCtx)
	}()

	select {
	case <-call.done:
		return call.err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (v *OIDCVerifier) refreshJWKS(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, v.cfg.JWKSURL, nil)
	if err != nil {
		return err
	}
	resp, err := v.client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode >= 400 {
		return fmt.Errorf("JWKS endpoint HTTP %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))
	if err != nil {
		return err
	}
	var doc struct {
		Keys []jwkKey `json:"keys"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return err
	}
	byID := make(map[string]any, len(doc.Keys))
	all := make([]any, 0, len(doc.Keys))
	for _, k := range doc.Keys {
		pub, err := parseJWK(k)
		if err != nil || pub == nil {
			continue
		}
		if k.Kid != "" {
			byID[k.Kid] = pub
		}
		all = append(all, pub)
	}
	if len(all) == 0 {
		return errors.New("JWKS contained no usable RSA/EC signing keys")
	}
	v.mu.Lock()
	nowRefresh := time.Now().UTC()
	v.keys, v.allKey, v.expAt, v.lastRefreshAt = byID, all, nowRefresh.Add(v.cfg.CacheTTL), nowRefresh
	v.mu.Unlock()
	return nil
}

func parseJWK(k jwkKey) (any, error) {
	switch k.Kty {
	case "RSA":
		nb, err := base64.RawURLEncoding.DecodeString(k.N)
		if err != nil || len(nb) == 0 {
			return nil, errors.New("invalid RSA modulus")
		}
		eb, err := base64.RawURLEncoding.DecodeString(k.E)
		if err != nil || len(eb) == 0 {
			return nil, errors.New("invalid RSA exponent")
		}
		eVal := new(big.Int).SetBytes(eb)
		if !eVal.IsInt64() || eVal.Int64() < 3 {
			return nil, errors.New("invalid RSA exponent")
		}
		return &rsa.PublicKey{N: new(big.Int).SetBytes(nb), E: int(eVal.Int64())}, nil
	case "EC":
		var curve elliptic.Curve
		switch k.Crv {
		case "P-256":
			curve = elliptic.P256()
		case "P-384":
			curve = elliptic.P384()
		case "P-521":
			curve = elliptic.P521()
		default:
			return nil, fmt.Errorf("unsupported EC curve %q", k.Crv)
		}
		xb, err1 := base64.RawURLEncoding.DecodeString(k.X)
		yb, err2 := base64.RawURLEncoding.DecodeString(k.Y)
		if err1 != nil || err2 != nil {
			return nil, errors.New("invalid EC coordinates")
		}
		pub := &ecdsa.PublicKey{Curve: curve, X: new(big.Int).SetBytes(xb), Y: new(big.Int).SetBytes(yb)}
		if !curve.IsOnCurve(pub.X, pub.Y) {
			return nil, errors.New("EC point not on curve")
		}
		return pub, nil
	default:
		return nil, nil
	}
}

func verifyJWSSig(alg string, signingInput, sig []byte, pub any) bool {
	var hashAlg crypto.Hash
	var h hash.Hash
	switch alg {
	case "RS256", "ES256":
		hashAlg, h = crypto.SHA256, sha256.New()
	case "RS384", "ES384":
		hashAlg, h = crypto.SHA384, sha512.New384()
	case "RS512", "ES512":
		hashAlg, h = crypto.SHA512, sha512.New()
	default:
		return false
	}
	_, _ = h.Write(signingInput)
	digest := h.Sum(nil)

	switch k := pub.(type) {
	case *rsa.PublicKey:
		return strings.HasPrefix(alg, "RS") && rsa.VerifyPKCS1v15(k, hashAlg, digest, sig) == nil
	case *ecdsa.PublicKey:
		if !strings.HasPrefix(alg, "ES") {
			return false
		}
		keyBytes := (k.Curve.Params().BitSize + 7) / 8
		if len(sig) != 2*keyBytes {
			return false
		}
		r := new(big.Int).SetBytes(sig[:keyBytes])
		s := new(big.Int).SetBytes(sig[keyBytes:])
		return ecdsa.Verify(k, digest, r, s)
	default:
		return false
	}
}

func numericClaim(v any) (int64, bool) {
	switch x := v.(type) {
	case float64:
		return int64(x), true
	case int64:
		return x, true
	case int:
		return int64(x), true
	default:
		return 0, false
	}
}

func audMatches(v any, want string) bool {
	switch a := v.(type) {
	case string:
		return a == want
	case []any:
		for _, item := range a {
			if s, ok := item.(string); ok && s == want {
				return true
			}
		}
	}
	return false
}
