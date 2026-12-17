package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
)

// defaultServer is the control and data plane address used when no flag,
// environment variable, profile or project config names one.
const defaultServer = "http://127.0.0.1:4174"

// decodeExactJSON decodes JSON keeping numbers as json.Number, so values such
// as 64-bit IDs and decimals reach the server or a diff unchanged.
func decodeExactJSON(raw []byte, dst any) error {
	// Decoder.Decode stops after the first value; reject trailing content.
	if !json.Valid(raw) {
		return errors.New("invalid JSON")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	return dec.Decode(dst)
}

// parseParamsFlag parses a --params value. An empty value means no parameters.
func parseParamsFlag(raw string) (map[string]any, error) {
	if strings.TrimSpace(raw) == "" {
		return map[string]any{}, nil
	}
	var params map[string]any
	if err := decodeExactJSON([]byte(raw), &params); err != nil || params == nil {
		return nil, errors.New("--params must be a JSON object")
	}
	return params, nil
}
