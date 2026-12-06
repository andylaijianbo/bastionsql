package params

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
)

const MaxPatternLength = 256

var (
	paramNameRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)
	uuidRe      = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	dateRe      = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

	ValidTypes = map[string]bool{
		"STRING":    true,
		"TEXT":      true,
		"INTEGER":   true,
		"NUMBER":    true,
		"NUMERIC":   true,
		"BOOLEAN":   true,
		"DATE":      true,
		"TIMESTAMP": true,
		"UUID":      true,
		"JSON":      true,
	}

	ValidSources = map[string]bool{
		"QUERY":  true,
		"PATH":   true,
		"BODY":   true,
		"HEADER": true,
	}
)

// ParamDef specifies a single API input parameter contract.
type ParamDef struct {
	Name      string   `json:"name"`
	Type      string   `json:"type"`
	Source    string   `json:"source"`
	Required  bool     `json:"required"`
	Default   any      `json:"default,omitempty"`
	Example   string   `json:"example,omitempty"`
	Pattern   string   `json:"pattern,omitempty"`
	Enum      []string `json:"enum,omitempty"`
	Min       *float64 `json:"min,omitempty"`
	Max       *float64 `json:"max,omitempty"`
	MaxLength *int     `json:"maxLength,omitempty"`
}

// ValidateDefinitions checks static parameter schemas including Safe RE2 regex compilation.
func ValidateDefinitions(defs []ParamDef) []string {
	var errs []string
	seen := make(map[string]bool, len(defs))
	for i, d := range defs {
		name := strings.TrimSpace(d.Name)
		if !paramNameRe.MatchString(name) {
			errs = append(errs, fmt.Sprintf("params[%d].name %q must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$", i, d.Name))
		} else if seen[name] {
			errs = append(errs, fmt.Sprintf("duplicate parameter name %q", name))
		} else {
			seen[name] = true
		}

		normType := strings.ToUpper(strings.TrimSpace(d.Type))
		if !ValidTypes[normType] {
			errs = append(errs, fmt.Sprintf("parameter %q has unsupported type %q", d.Name, d.Type))
		}

		if strings.TrimSpace(d.Source) != "" {
			normSrc := strings.ToUpper(strings.TrimSpace(d.Source))
			if !ValidSources[normSrc] {
				errs = append(errs, fmt.Sprintf("parameter %q has unsupported source %q", d.Name, d.Source))
			}
		}

		if d.Pattern != "" {
			if len(d.Pattern) > MaxPatternLength {
				errs = append(errs, fmt.Sprintf("parameter %q pattern exceeds max length %d", d.Name, MaxPatternLength))
			} else if _, err := regexp.Compile(d.Pattern); err != nil {
				// Go stdlib regexp enforces RE2 linear-time evaluation (ReDoS-safe).
				errs = append(errs, fmt.Sprintf("parameter %q has invalid RE2 pattern: %v", d.Name, err))
			}
		}

		if d.Min != nil && d.Max != nil && *d.Min > *d.Max {
			errs = append(errs, fmt.Sprintf("parameter %q min (%v) cannot exceed max (%v)", d.Name, *d.Min, *d.Max))
		}
		if d.MaxLength != nil && *d.MaxLength < 0 {
			errs = append(errs, fmt.Sprintf("parameter %q maxLength must be non-negative", d.Name))
		}
	}
	return errs
}

// CoerceAndValidate coerces raw parameter values to their declared contract types and enforces bounds.
func CoerceAndValidate(defs []ParamDef, raw map[string]any) (map[string]any, error) {
	out := make(map[string]any, len(defs))
	for _, d := range defs {
		val, exists := raw[d.Name]
		if !exists || val == nil || val == "" {
			if d.Default != nil {
				val = d.Default
				exists = true
			} else if d.Required {
				return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Missing required parameter %q", d.Name), map[string]any{
					"field": d.Name,
				})
			} else {
				continue
			}
		}
		_ = exists

		coerced, err := coerceValue(d, val)
		if err != nil {
			return nil, err
		}
		out[d.Name] = coerced
	}
	return out, nil
}

func coerceValue(d ParamDef, val any) (any, error) {
	t := strings.ToUpper(strings.TrimSpace(d.Type))
	switch t {
	case "INTEGER":
		iv, err := toInt64(val)
		if err != nil {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q must be an integer", d.Name), map[string]any{"field": d.Name})
		}
		if d.Min != nil && float64(iv) < *d.Min {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q must be >= %v", d.Name, *d.Min), map[string]any{"field": d.Name})
		}
		if d.Max != nil && float64(iv) > *d.Max {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q must be <= %v", d.Name, *d.Max), map[string]any{"field": d.Name})
		}
		return iv, nil
	case "NUMBER", "NUMERIC":
		fv, err := toFloat64(val)
		if err != nil {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q must be a number", d.Name), map[string]any{"field": d.Name})
		}
		if d.Min != nil && fv < *d.Min {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q must be >= %v", d.Name, *d.Min), map[string]any{"field": d.Name})
		}
		if d.Max != nil && fv > *d.Max {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q must be <= %v", d.Name, *d.Max), map[string]any{"field": d.Name})
		}
		return fv, nil
	case "BOOLEAN":
		bv, err := toBool(val)
		if err != nil {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q must be a boolean", d.Name), map[string]any{"field": d.Name})
		}
		return bv, nil
	case "JSON":
		switch v := val.(type) {
		case string:
			if !json.Valid([]byte(v)) {
				return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q must be valid JSON", d.Name), map[string]any{"field": d.Name})
			}
			return v, nil
		default:
			b, err := json.Marshal(v)
			if err != nil {
				return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q must be JSON serializable", d.Name), map[string]any{"field": d.Name})
			}
			return string(b), nil
		}
	default:
		s := fmt.Sprint(val)
		if t == "UUID" && !uuidRe.MatchString(s) {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q must be a valid UUID", d.Name), map[string]any{"field": d.Name})
		}
		if t == "DATE" && !dateRe.MatchString(s) {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q must be YYYY-MM-DD", d.Name), map[string]any{"field": d.Name})
		}
		if d.MaxLength != nil && len(s) > *d.MaxLength {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q exceeds maxLength %d", d.Name, *d.MaxLength), map[string]any{"field": d.Name})
		}
		if len(d.Enum) > 0 {
			matched := false
			for _, e := range d.Enum {
				if s == e {
					matched = true
					break
				}
			}
			if !matched {
				return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q must be one of [%s]", d.Name, strings.Join(d.Enum, ", ")), map[string]any{"field": d.Name})
			}
		}
		if d.Pattern != "" {
			re, err := regexp.Compile(d.Pattern)
			if err != nil {
				return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q has invalid pattern", d.Name), map[string]any{"field": d.Name})
			}
			if !re.MatchString(s) {
				return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Parameter %q failed pattern validation", d.Name), map[string]any{"field": d.Name})
			}
		}
		return s, nil
	}
}

func toInt64(val any) (int64, error) {
	switch v := val.(type) {
	case int:
		return int64(v), nil
	case int64:
		return v, nil
	case float64:
		if float64(int64(v)) != v {
			return 0, fmt.Errorf("non-integral float")
		}
		return int64(v), nil
	case string:
		return strconv.ParseInt(strings.TrimSpace(v), 10, 64)
	default:
		return 0, fmt.Errorf("not an integer")
	}
}

func toFloat64(val any) (float64, error) {
	switch v := val.(type) {
	case int:
		return float64(v), nil
	case int64:
		return float64(v), nil
	case float64:
		return v, nil
	case string:
		return strconv.ParseFloat(strings.TrimSpace(v), 64)
	default:
		return 0, fmt.Errorf("not a number")
	}
}

func toBool(val any) (bool, error) {
	switch v := val.(type) {
	case bool:
		return v, nil
	case string:
		return strconv.ParseBool(strings.TrimSpace(v))
	default:
		return false, fmt.Errorf("not a boolean")
	}
}
