// Package text holds small string helpers shared by adapters. It exists so
// trimming and fallback rules are defined once instead of per surface.
package text

import "strings"

// FirstNonEmpty returns the first value that is non-empty after trimming
// surrounding whitespace, or the empty string.
func FirstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}
