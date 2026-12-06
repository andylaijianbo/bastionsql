package contract

import (
	"fmt"
	"strings"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/params"
)

// CompileCapabilityIR compiles an APIDefinition into a normalized CapabilityIR single source of truth.
func CompileCapabilityIR(apiID string, def APIDefinition) (*CapabilityIR, error) {
	id := strings.TrimSpace(apiID)
	if id == "" {
		id = strings.TrimSpace(def.API.ID)
	}
	if id == "" {
		return nil, berr.New(berr.CodeValidationFailed, "apiId is required to compile CapabilityIR")
	}

	kind := def.API.Kind
	if kind == "" {
		kind = KindSQLRead
	}
	sideEffect := "read"
	switch kind {
	case KindSQLRead:
		sideEffect = "read"
	case KindSQLWrite:
		sideEffect = "write"
	case KindHTTPUpstream:
		m := strings.ToUpper(strings.TrimSpace(def.API.Method))
		if m != "" && m != "GET" && m != "HEAD" && m != "OPTIONS" {
			sideEffect = "write"
		}
	default:
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("unsupported capability kind %q", kind))
	}

	method := strings.ToUpper(strings.TrimSpace(def.API.Method))
	if method == "" {
		if kind == KindSQLWrite {
			method = "POST"
		} else {
			method = "GET"
		}
	}

	path := strings.TrimSpace(def.API.Path)
	if path == "" || !strings.HasPrefix(path, "/") {
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("API path %q must start with '/'", path))
	}

	limits := def.API.Limits
	if limits.TimeoutMs <= 0 {
		limits.TimeoutMs = 3000
	}
	if limits.MaxRows <= 0 {
		limits.MaxRows = 100
	}
	if kind == KindSQLWrite && limits.BatchThreshold <= 0 {
		limits.BatchThreshold = 100
	}

	fieldsCopy := make([]FieldDef, len(def.Fields))
	for i, f := range def.Fields {
		if f.Permission == "" {
			switch strings.ToLower(strings.TrimSpace(f.Exposure)) {
			case "deny":
				f.Permission = FieldDenied
			case "mask":
				f.Permission = FieldMasked
			default:
				f.Permission = FieldAllowed
			}
		}
		if f.Type == "" {
			f.Type = "TEXT"
		}
		fieldsCopy[i] = f
	}

	toolName := strings.ReplaceAll(id, "-", "_")

	return &CapabilityIR{
		APIID:      id,
		ToolName:   toolName,
		Name:       def.API.Name,
		Desc:       def.API.Description,
		Kind:       kind,
		SideEffect: sideEffect,
		Method:     method,
		Path:       path,
		Toolset:    def.API.Toolset,
		DataSource: def.API.DataSource,
		SQL:        def.SQL,
		Params:     append([]params.ParamDef(nil), def.Params...),
		Fields:     fieldsCopy,
		Limits:     limits,
		Pagination: def.API.Pagination,
		Agentic:    def.API.Agentic,
	}, nil
}

// ProjectEffectiveFields enforces least-privilege field intersection:
// Denied fields are strictly excluded regardless of binding grants.
func ProjectEffectiveFields(ir *CapabilityIR, env string, bindingAllowed []string, rateLimitPerMin int) EffectiveContract {
	if env == "" {
		env = "prod"
	}
	var allowedSet map[string]bool
	if len(bindingAllowed) > 0 {
		allowedSet = make(map[string]bool, len(bindingAllowed))
		for _, name := range bindingAllowed {
			allowedSet[name] = true
		}
	}

	var effective []FieldDef
	var denied []string
	for _, f := range ir.Fields {
		isDenied := strings.EqualFold(string(f.Permission), string(FieldDenied)) || strings.EqualFold(f.Exposure, "deny")
		if isDenied {
			denied = append(denied, f.Name)
			continue
		}
		if allowedSet != nil && !allowedSet[f.Name] {
			denied = append(denied, f.Name)
			continue
		}
		effective = append(effective, f)
	}

	return EffectiveContract{
		IR:              ir,
		Environment:     env,
		EffectiveFields: effective,
		DeniedFields:    denied,
		RateLimitPerMin: rateLimitPerMin,
	}
}
