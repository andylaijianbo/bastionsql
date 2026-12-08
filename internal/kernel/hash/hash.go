package hash

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sync"
)

var bufPool = sync.Pool{New: func() any { return new(bytes.Buffer) }}

// CanonicalJSON serializes an arbitrary JSON-compatible value with recursively sorted map keys
// and HTML escaping disabled (RFC 8785 / JCS compatible).
func CanonicalJSON(v any) ([]byte, error) {
	if isDirectJSONTree(v) {
		return encodeNoEscape(v)
	}
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, fmt.Errorf("marshal for canonical json: %w", err)
	}
	var generic any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&generic); err != nil {
		return nil, fmt.Errorf("decode for canonical json: %w", err)
	}
	return encodeNoEscape(generic)
}

func encodeNoEscape(v any) ([]byte, error) {
	buf := bufPool.Get().(*bytes.Buffer)
	buf.Reset()
	enc := json.NewEncoder(buf)
	enc.SetEscapeHTML(false)
	err := enc.Encode(v)
	if err != nil {
		if buf.Cap() <= 64*1024 {
			bufPool.Put(buf)
		}
		return nil, fmt.Errorf("encode canonical json: %w", err)
	}
	b := buf.Bytes()
	if len(b) > 0 && b[len(b)-1] == '\n' {
		b = b[:len(b)-1]
	}
	out := bytes.Clone(b)
	if buf.Cap() <= 64*1024 {
		bufPool.Put(buf)
	}
	return out, nil
}

func isDirectJSONTree(v any) bool {
	switch x := v.(type) {
	case nil, string, bool, int, int64, float64, json.Number, []string:
		return true
	case []any:
		for _, it := range x {
			if !isDirectJSONTree(it) {
				return false
			}
		}
		return true
	case map[string]any:
		for _, mv := range x {
			if !isDirectJSONTree(mv) {
				return false
			}
		}
		return true
	default:
		return false
	}
}

// SHA256Hex returns the lowercase hex SHA-256 digest of data.
func SHA256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	var out [64]byte
	hex.Encode(out[:], sum[:])
	return string(out[:])
}

// DefinitionHash computes a deterministic sha256:<hex> identity for an API definition.
func DefinitionHash(def any) (string, error) {
	b, err := CanonicalJSON(def)
	if err != nil {
		return "", err
	}
	return "sha256:" + SHA256Hex(b), nil
}

// HMACSHA256Hex computes a lowercase hex HMAC-SHA256 over msg using key.
func HMACSHA256Hex(key, msg []byte) string {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write(msg)
	var sumBuf [sha256.Size]byte
	var out [64]byte
	hex.Encode(out[:], mac.Sum(sumBuf[:0]))
	return string(out[:])
}

// ConstantTimeEqual compares two strings in constant time.
func ConstantTimeEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}
