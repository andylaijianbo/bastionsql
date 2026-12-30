package params

import (
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

const MaxPatternLength = 256

var (
	paramNameRe  = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)
	uuidRe       = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	regexCache   = make(map[string]*regexp.Regexp, 64)
	regexMu      sync.RWMutex
	ValidTypes   = map[string]bool{"STRING": true, "TEXT": true, "INTEGER": true, "NUMBER": true, "NUMERIC": true, "BOOLEAN": true, "DATE": true, "TIMESTAMP": true, "UUID": true, "JSON": true}
	ValidSources = map[string]bool{"QUERY": true, "PATH": true, "BODY": true, "HEADER": true}
)

type ParamDef struct {
	Name     string `json:"name"`
	Type     string `json:"type"`
	Source   string `json:"source"`
	Required bool   `json:"required"`
	// Description tells API consumers and agents what the parameter means. It
	// is published in OpenAPI and MCP tool input schemas.
	Description string   `json:"description,omitempty"`
	Default     any      `json:"default,omitempty"`
	Example     string   `json:"example,omitempty"`
	Pattern     string   `json:"pattern,omitempty"`
	Enum        []string `json:"enum,omitempty"`
	Min         *float64 `json:"min,omitempty"`
	Max         *float64 `json:"max,omitempty"`
	MaxLength   *int     `json:"maxLength,omitempty"`
}

func getCompiledRegex(pattern string) (*regexp.Regexp, error) {
	if len(pattern) > MaxPatternLength {
		return nil, fmt.Errorf("pattern exceeds max length %d", MaxPatternLength)
	}
	regexMu.RLock()
	re, ok := regexCache[pattern]
	regexMu.RUnlock()
	if ok {
		return re, nil
	}
	re, err := regexp.Compile(pattern)
	if err != nil {
		return nil, err
	}
	regexMu.Lock()
	if existing, exists := regexCache[pattern]; exists {
		regexMu.Unlock()
		return existing, nil
	}
	if len(regexCache) >= 2048 {
		clear(regexCache)
	}
	regexCache[pattern] = re
	regexMu.Unlock()
	return re, nil
}

func ValidateDefinitions(defs []ParamDef) []string {
	var errs []string
	seen := make(map[string]bool, len(defs))
	for i, d := range defs {
		if !paramNameRe.MatchString(d.Name) {
			errs = append(errs, fmt.Sprintf("params[%d].name %q must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$", i, d.Name))
		} else if seen[d.Name] {
			errs = append(errs, fmt.Sprintf("duplicate parameter name %q", d.Name))
		} else {
			seen[d.Name] = true
		}
		nt := strings.ToUpper(strings.TrimSpace(d.Type))
		if !ValidTypes[nt] {
			errs = append(errs, fmt.Sprintf("parameter %q has unsupported type %q", d.Name, d.Type))
		}
		if s := strings.ToUpper(strings.TrimSpace(d.Source)); s != "" && !ValidSources[s] {
			errs = append(errs, fmt.Sprintf("parameter %q has unsupported source %q", d.Name, d.Source))
		}
		if d.Pattern != "" {
			if _, err := getCompiledRegex(d.Pattern); err != nil {
				errs = append(errs, fmt.Sprintf("parameter %q has invalid RE2 pattern: %v", d.Name, err))
			}
		}
		if (d.Min != nil && !isFinite(*d.Min)) || (d.Max != nil && !isFinite(*d.Max)) {
			errs = append(errs, fmt.Sprintf("parameter %q min/max must be finite", d.Name))
		} else if d.Min != nil && d.Max != nil && *d.Min > *d.Max {
			errs = append(errs, fmt.Sprintf("parameter %q min (%v) cannot exceed max (%v)", d.Name, *d.Min, *d.Max))
		}
		if d.MaxLength != nil && *d.MaxLength < 0 {
			errs = append(errs, fmt.Sprintf("parameter %q maxLength must be non-negative", d.Name))
		}
		if d.Default != nil && d.Default != "" && ValidTypes[nt] {
			if _, err := coerceValue(d, d.Default); err != nil {
				errs = append(errs, fmt.Sprintf("parameter %q default is invalid: %v", d.Name, err))
			}
		}
	}
	return errs
}

func CoerceAndValidate(defs []ParamDef, raw map[string]any) (map[string]any, error) {
	out := make(map[string]any, len(defs))
	for _, d := range defs {
		val, exists := raw[d.Name]
		if !exists || val == nil || val == "" {
			if d.Default != nil {
				val = d.Default
			} else if d.Required {
				return nil, valErr(d.Name, fmt.Sprintf("Missing required parameter %q", d.Name))
			} else {
				continue
			}
		}
		coerced, err := coerceValue(d, val)
		if err != nil {
			return nil, err
		}
		out[d.Name] = coerced
	}
	return out, nil
}

func valErr(field, msg string) *berr.BastionError {
	return berr.New(berr.CodeValidationFailed, msg, map[string]any{"field": field})
}

// CoerceValue validates and coerces one caller-supplied value using the same
// rules as CoerceAndValidate, for features that bind values outside the
// declared parameter list (such as whitelisted query filters).
func CoerceValue(def ParamDef, val any) (any, error) { return coerceValue(def, val) }
func isFinite(f float64) bool                        { return !math.IsNaN(f) && !math.IsInf(f, 0) }
func checkRange(d ParamDef, v float64) error {
	if d.Min != nil && isFinite(*d.Min) && v < *d.Min {
		return valErr(d.Name, fmt.Sprintf("Parameter %q must be >= %v", d.Name, *d.Min))
	}
	if d.Max != nil && isFinite(*d.Max) && v > *d.Max {
		return valErr(d.Name, fmt.Sprintf("Parameter %q must be <= %v", d.Name, *d.Max))
	}
	return nil
}
func checkEnum(d ParamDef, repr string) error {
	if len(d.Enum) == 0 {
		return nil
	}
	for _, e := range d.Enum {
		if repr == e {
			return nil
		}
	}
	return valErr(d.Name, fmt.Sprintf("Parameter %q must be one of [%s]", d.Name, strings.Join(d.Enum, ", ")))
}

func coerceValue(d ParamDef, val any) (any, error) {
	t := strings.ToUpper(strings.TrimSpace(d.Type))
	switch t {
	case "INTEGER":
		iv, err := toInt64(val)
		if err != nil {
			return nil, valErr(d.Name, fmt.Sprintf("Parameter %q must be an integer", d.Name))
		}
		if err := checkRange(d, float64(iv)); err != nil {
			return nil, err
		}
		if len(d.Enum) > 0 {
			return iv, checkEnum(d, strconv.FormatInt(iv, 10))
		}
		return iv, nil
	case "NUMBER", "NUMERIC":
		fv, err := toFloat64(val)
		if err != nil || !isFinite(fv) {
			return nil, valErr(d.Name, fmt.Sprintf("Parameter %q must be a finite number", d.Name))
		}
		if err := checkRange(d, fv); err != nil {
			return nil, err
		}
		if len(d.Enum) > 0 {
			for _, e := range d.Enum {
				if ef, eErr := strconv.ParseFloat(strings.TrimSpace(e), 64); eErr == nil && ef == fv {
					return fv, nil
				}
			}
			return nil, valErr(d.Name, fmt.Sprintf("Parameter %q must be one of [%s]", d.Name, strings.Join(d.Enum, ", ")))
		}
		return fv, nil
	case "BOOLEAN":
		bv, err := toBool(val)
		if err != nil {
			return nil, valErr(d.Name, fmt.Sprintf("Parameter %q must be a boolean", d.Name))
		}
		if len(d.Enum) > 0 {
			return bv, checkEnum(d, strconv.FormatBool(bv))
		}
		return bv, nil
	case "JSON":
		js, ok := val.(string)
		if ok {
			if !json.Valid([]byte(js)) {
				return nil, valErr(d.Name, fmt.Sprintf("Parameter %q must be valid JSON", d.Name))
			}
		} else if b, err := json.Marshal(val); err != nil {
			return nil, valErr(d.Name, fmt.Sprintf("Parameter %q must be JSON serializable", d.Name))
		} else {
			js = string(b)
		}
		if d.MaxLength != nil && utf8.RuneCountInString(js) > *d.MaxLength {
			return nil, valErr(d.Name, fmt.Sprintf("Parameter %q exceeds maxLength %d", d.Name, *d.MaxLength))
		}
		return js, nil
	default:
		s, ok := scalarToString(val)
		if !ok {
			return nil, valErr(d.Name, fmt.Sprintf("Parameter %q must be a scalar value", d.Name))
		}
		if (t == "UUID" && !uuidRe.MatchString(s)) || (t == "DATE" && !hasLayout(s, "2006-01-02")) || (t == "TIMESTAMP" && !isValidTimestamp(s)) {
			return nil, valErr(d.Name, fmt.Sprintf("Parameter %q has invalid %s format", d.Name, strings.ToLower(t)))
		}
		if d.MaxLength != nil && utf8.RuneCountInString(s) > *d.MaxLength {
			return nil, valErr(d.Name, fmt.Sprintf("Parameter %q exceeds maxLength %d", d.Name, *d.MaxLength))
		}
		if err := checkEnum(d, s); err != nil {
			return nil, err
		}
		if d.Pattern != "" {
			re, err := getCompiledRegex(d.Pattern)
			if err != nil {
				return nil, valErr(d.Name, fmt.Sprintf("Parameter %q has invalid pattern", d.Name))
			}
			if !re.MatchString(s) {
				return nil, valErr(d.Name, fmt.Sprintf("Parameter %q failed pattern validation", d.Name))
			}
		}
		return s, nil
	}
}

func hasLayout(s, layout string) bool { _, err := time.Parse(layout, s); return err == nil }
func isValidTimestamp(s string) bool {
	for _, l := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02 15:04:05", "2006-01-02T15:04:05"} {
		if hasLayout(s, l) {
			return true
		}
	}
	return false
}

func scalarToString(val any) (string, bool) {
	switch v := val.(type) {
	case string:
		return v, true
	case json.Number:
		return v.String(), true
	case int:
		return strconv.Itoa(v), true
	case int64:
		return strconv.FormatInt(v, 10), true
	case int32:
		return strconv.FormatInt(int64(v), 10), true
	case uint64:
		return strconv.FormatUint(v, 10), true
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64), isFinite(v)
	case bool:
		return strconv.FormatBool(v), true
	}
	return "", false
}

func toInt64(val any) (int64, error) {
	switch v := val.(type) {
	case int:
		return int64(v), nil
	case int64:
		return v, nil
	case int32:
		return int64(v), nil
	case uint:
		if uint64(v) > math.MaxInt64 {
			return 0, fmt.Errorf("overflow")
		}
		return int64(v), nil
	case uint64:
		if v > math.MaxInt64 {
			return 0, fmt.Errorf("overflow")
		}
		return int64(v), nil
	case json.Number:
		s := strings.TrimSpace(v.String())
		if strings.Contains(s, "/") {
			return 0, fmt.Errorf("non-integral")
		}
		if iv, err := strconv.ParseInt(s, 10, 64); err == nil {
			return iv, nil
		}
		// Handle decimal/exponent integer forms such as "100.0" or "1e3" with exact
		// arbitrary-precision arithmetic rather than float64 rounding.
		r, ok := new(big.Rat).SetString(s)
		if !ok || !r.IsInt() || !r.Num().IsInt64() {
			return 0, fmt.Errorf("integer overflow or non-integral")
		}
		return r.Num().Int64(), nil
	case float64:
		// Explicit bounds check: float64(math.MaxInt64) rounds to 2^63 and
		// float->int overflow behavior differs between amd64 and arm64.
		if !isFinite(v) || v < -9223372036854775808.0 || v >= 9223372036854775808.0 || math.Trunc(v) != v {
			return 0, fmt.Errorf("non-integral or overflow")
		}
		return int64(v), nil
	case float32:
		fv := float64(v)
		if !isFinite(fv) || fv < -9223372036854775808.0 || fv >= 9223372036854775808.0 || math.Trunc(fv) != fv {
			return 0, fmt.Errorf("non-integral or overflow")
		}
		return int64(fv), nil
	case string:
		return strconv.ParseInt(strings.TrimSpace(v), 10, 64)
	}
	return 0, fmt.Errorf("not an integer")
}

func toFloat64(val any) (float64, error) {
	switch v := val.(type) {
	case int:
		return float64(v), nil
	case int64:
		return float64(v), nil
	case int32:
		return float64(v), nil
	case uint64:
		return float64(v), nil
	case json.Number:
		return strconv.ParseFloat(strings.TrimSpace(v.String()), 64)
	case float64:
		return v, nil
	case float32:
		return float64(v), nil
	case string:
		return strconv.ParseFloat(strings.TrimSpace(v), 64)
	}
	return 0, fmt.Errorf("not a number")
}

func toBool(val any) (bool, error) {
	switch v := val.(type) {
	case bool:
		return v, nil
	case int:
		if v == 0 || v == 1 {
			return v == 1, nil
		}
	case int64:
		if v == 0 || v == 1 {
			return v == 1, nil
		}
	case float64:
		if v == 0 || v == 1 {
			return v == 1, nil
		}
	case string:
		return strconv.ParseBool(strings.TrimSpace(v))
	}
	return false, fmt.Errorf("not a boolean")
}
