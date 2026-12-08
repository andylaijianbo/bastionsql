package hash

import (
	"math"
	"strings"
	"testing"
)

func TestHashSecurityAndDeterminism(t *testing.T) {
	a := map[string]any{"z": 1, "a": map[string]any{"d": true, "b": "hello<world>"}}
	b := map[string]any{"a": map[string]any{"b": "hello<world>", "d": true}, "z": 1}

	ca, err := CanonicalJSON(a)
	if err != nil {
		t.Fatalf("CanonicalJSON(a): %v", err)
	}
	cb, err := CanonicalJSON(b)
	if err != nil {
		t.Fatalf("CanonicalJSON(b): %v", err)
	}
	if string(ca) != string(cb) {
		t.Fatalf("CanonicalJSON mismatch: %s vs %s", ca, cb)
	}
	if !strings.Contains(string(ca), "<world>") {
		t.Fatalf("CanonicalJSON should preserve HTML chars unescaped, got %s", ca)
	}
	if _, err := CanonicalJSON(map[string]any{"bad": math.NaN()}); err == nil {
		t.Fatalf("expected error on NaN")
	}
	if _, err := CanonicalJSON(map[string]any{"bad": math.Inf(1)}); err == nil {
		t.Fatalf("expected error on +Inf")
	}

	ha, err := DefinitionHash(a)
	if err != nil {
		t.Fatalf("DefinitionHash(a): %v", err)
	}
	hb, err := DefinitionHash(b)
	if err != nil {
		t.Fatalf("DefinitionHash(b): %v", err)
	}
	if ha != hb || !strings.HasPrefix(ha, "sha256:") || len(ha) != 7+64 {
		t.Fatalf("unexpected DefinitionHash: ha=%q hb=%q", ha, hb)
	}
	if len(SHA256Hex([]byte("abc"))) != 64 {
		t.Fatalf("unexpected SHA256Hex length")
	}
	sig := HMACSHA256Hex([]byte("secret"), []byte("message"))
	if !ConstantTimeEqual(sig, HMACSHA256Hex([]byte("secret"), []byte("message"))) {
		t.Fatalf("HMAC mismatch for identical input")
	}
	if ConstantTimeEqual(sig, HMACSHA256Hex([]byte("other"), []byte("message"))) {
		t.Fatalf("HMAC matched wrong key")
	}
}
