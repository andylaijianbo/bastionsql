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

// SplitCSV splits a comma-separated value, trimming each part and dropping
// empty parts. A blank input returns nil so callers can treat "unset" and
// "no values" the same way.
func SplitCSV(s string) []string {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	parts := strings.Split(s, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if t := strings.TrimSpace(p); t != "" {
			out = append(out, t)
		}
	}
	return out
}

var toolNameReplacer = strings.NewReplacer("-", "_", ".", "_", "/", "_", " ", "_")

// MCPToolName returns the MCP tool name derived from an API ID. Shared between
// the contract compiler and release activation checks so both agree on names.
func MCPToolName(apiID string) string {
	return toolNameReplacer.Replace(strings.TrimSpace(apiID))
}
