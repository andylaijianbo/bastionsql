// Package environment defines the canonical environment dimension
// (ADR-0030). Every layer reads and writes environment names through these
// helpers so casing, whitespace and the legacy empty default never diverge.
package environment

import (
	"slices"
	"strings"
)

const (
	Dev  = "dev"
	Test = "test"
	Prod = "prod"
)

// Normalize trims whitespace and lowercases the name. It does not default an
// empty value, so callers that treat "unset" as "all" (filters) can.
func Normalize(raw string) string {
	return strings.ToLower(strings.TrimSpace(raw))
}

// Default normalizes the name and maps empty to prod, the documented legacy
// default for rows written before the environment dimension existed.
func Default(raw string) string {
	if env := Normalize(raw); env != "" {
		return env
	}
	return Prod
}

// All returns the allowed environments in promotion order. The web client
// mirrors this list as releaseEnvironments; internal/architecture keeps the
// two equal.
func All() []string {
	return []string{Dev, Test, Prod}
}

// Valid reports whether the name is one of the allowed environments.
func Valid(raw string) bool {
	return slices.Contains(All(), Normalize(raw))
}
