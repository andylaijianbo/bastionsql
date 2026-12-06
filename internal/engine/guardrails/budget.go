package guardrails

import "encoding/json"

const DefaultMaxResponseBytes = 1024 * 1024 // 1 MiB

// EnforceByteBudget trims rows so the JSON-encoded `data` array fits within maxBytes.
func EnforceByteBudget(rows []map[string]any, maxBytes int) (trimmed []map[string]any, byteLen int, truncated bool) {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxResponseBytes
	}
	if len(rows) == 0 {
		return rows, 2, false // "[]"
	}

	full, err := json.Marshal(rows)
	if err == nil && len(full) <= maxBytes {
		return rows, len(full), false
	}

	// Binary or incremental fit so serialized payload <= maxBytes
	out := make([]map[string]any, 0, len(rows))
	runningBytes := 2 // []
	for _, r := range rows {
		rb, err := json.Marshal(r)
		if err != nil {
			continue
		}
		sep := 0
		if len(out) > 0 {
			sep = 1
		}
		if runningBytes+sep+len(rb) > maxBytes {
			return out, runningBytes, true
		}
		out = append(out, r)
		runningBytes += sep + len(rb)
	}
	return out, runningBytes, false
}
