// Package ids is the single source of opaque identifiers: session IDs,
// credential prefixes, audit event IDs, trace IDs and other random tokens.
// Packages must not call crypto/rand directly to build an identifier.
package ids

import (
	"crypto/rand"
	"encoding/hex"
	"regexp"
)

// Hex returns n cryptographically random bytes encoded as lowercase hex.
func Hex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic("ids: crypto/rand unavailable: " + err.Error())
	}
	return hex.EncodeToString(b)
}

// New returns prefix followed by n random bytes encoded as lowercase hex,
// e.g. New("evt_", 16) => "evt_3f..." with 32 hex characters of entropy.
func New(prefix string, n int) string {
	return prefix + Hex(n)
}

var slugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,63}$`)

// ValidSlug checks a lowercase control-plane ID without normalizing the input.
func ValidSlug(id string) bool { return slugPattern.MatchString(id) }
