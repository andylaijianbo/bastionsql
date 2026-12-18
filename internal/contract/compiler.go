package contract

import (
	"encoding/json"
	"fmt"
	"maps"
	"strings"

	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/params"
)

// Execution limits. A contract without its own limit gets the default; the
// compiler applies them, and executors fall back to the same values when
// called without a compiled contract.
const (
	MaxAllowedTimeoutMs   = 120_000
	MaxAllowedRows        = 10_000
	DefaultTimeoutMs      = 3000
	DefaultMaxRows        = 100
	DefaultBatchThreshold = 100
)

func clonePtr[T any](p *T) *T {
	if p == nil {
		return nil
	}
	c := *p
	return &c
}

// CompileStored decodes a persisted definition (release, candidate or draft
// JSON) and compiles it. Readers of stored definitions use it so a row that no
// longer decodes fails the same way everywhere.
func CompileStored(apiID string, raw []byte) (APIDefinition, *CapabilityIR, error) {
	def, err := DecodeStored(apiID, raw)
	if err != nil {
		return def, nil, err
	}
	ir, err := CompileCapabilityIR(apiID, def)
	return def, ir, err
}

// DecodeStored decodes a persisted definition without compiling it, for
// readers that compile only some rows. It fails like CompileStored.
func DecodeStored(apiID string, raw []byte) (APIDefinition, error) {
	var def APIDefinition
	if err := json.Unmarshal(raw, &def); err != nil {
		return def, berr.Internal(berr.CodeExecutionFailed, fmt.Sprintf("Corrupt stored definition for %s", apiID), err)
	}
	return def, nil
}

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
	method := strings.ToUpper(strings.TrimSpace(def.API.Method))
	if method == "" {
		method = map[bool]string{true: "POST", false: "GET"}[kind == KindSQLWrite]
	}
	switch method {
	case "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD":
	default:
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("unsupported HTTP method %q", def.API.Method))
	}
	sideEffect := "read"
	switch kind {
	case KindSQLRead:
	case KindWorkflow:
		if err := validateWorkflow(id, def); err != nil {
			return nil, berr.New(berr.CodeValidationFailed, err.Error())
		}
	case KindPythonTransform:
		if def.API.Python == nil || strings.TrimSpace(def.API.Python.Script) == "" {
			return nil, berr.New(berr.CodeValidationFailed, "python-transform APIs require python.script")
		}
		if strings.TrimSpace(def.SQL) == "" {
			return nil, berr.New(berr.CodeValidationFailed, "python-transform APIs require a read-only SQL source")
		}
	case KindSQLWrite:
		sideEffect = "write"
	case KindHTTPUpstream:
		m := method
		if def.API.Upstream != nil && strings.TrimSpace(def.API.Upstream.Method) != "" {
			m = strings.ToUpper(strings.TrimSpace(def.API.Upstream.Method))
		}
		if m != "GET" && m != "HEAD" && m != "OPTIONS" {
			sideEffect = "write"
		}
	default:
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("unsupported capability kind %q", kind))
	}
	path := strings.TrimSpace(def.API.Path)
	if path == "" || !strings.HasPrefix(path, "/") || strings.ContainsAny(path, "?# \t\r\n") {
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("API path %q must start with '/' and not contain query/whitespace", def.API.Path))
	}
	if errs := params.ValidateDefinitions(def.Params); len(errs) > 0 {
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("invalid parameter definition: %s", errs[0]))
	}
	limits := def.API.Limits
	if limits.TimeoutMs <= 0 {
		limits.TimeoutMs = DefaultTimeoutMs
	} else if limits.TimeoutMs > MaxAllowedTimeoutMs {
		limits.TimeoutMs = MaxAllowedTimeoutMs
	}
	if limits.MaxRows <= 0 {
		limits.MaxRows = DefaultMaxRows
	} else if limits.MaxRows > MaxAllowedRows {
		limits.MaxRows = MaxAllowedRows
	}
	if kind == KindSQLWrite && limits.BatchThreshold <= 0 {
		limits.BatchThreshold = DefaultBatchThreshold
	}

	if kind == KindWorkflow && len(def.Fields) == 0 {
		def.Fields = workflowOutputFields(def.API.Workflow)
	}
	fields := make([]FieldDef, len(def.Fields))
	seen := make(map[string]bool, len(def.Fields))
	for i, f := range def.Fields {
		fname := strings.TrimSpace(f.Name)
		if fname == "" {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("fields[%d].name is required", i))
		}
		low := strings.ToLower(fname)
		if seen[low] {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("duplicate field name %q", fname))
		}
		seen[low], f.Name = true, fname
		perm, err := normalizeFieldPermission(f)
		if err != nil {
			return nil, err
		}
		f.Permission, f.Exposure = perm, ""
		if f.Type == "" {
			f.Type = "TEXT"
		}
		fields[i] = f
	}
	paramsCopy := make([]params.ParamDef, len(def.Params))
	for i, p := range def.Params {
		if len(p.Enum) > 0 {
			p.Enum = append([]string(nil), p.Enum...)
		}
		p.Min, p.Max, p.MaxLength = clonePtr(p.Min), clonePtr(p.Max), clonePtr(p.MaxLength)
		paramsCopy[i] = p
	}
	pagCopy := clonePtr(def.API.Pagination)
	if pagCopy != nil {
		pagCopy.OrderBy = append([]OrderBySpec(nil), def.API.Pagination.OrderBy...)
	}
	agCopy := clonePtr(def.API.Agentic)
	if agCopy != nil {
		agCopy.RowScope = clonePtr(def.API.Agentic.RowScope)
	}
	pyCopy := clonePtr(def.API.Python)
	if pyCopy != nil {
		if pyCopy.Script == "" || len(pyCopy.Script) > 64*1024 {
			return nil, berr.New(berr.CodeValidationFailed, "python.script must be between 1 and 65536 bytes")
		}
		if pyCopy.MaxMemoryMB <= 0 {
			pyCopy.MaxMemoryMB = 128
		} else if pyCopy.MaxMemoryMB > 1024 {
			pyCopy.MaxMemoryMB = 1024
		}
		if pyCopy.TimeoutMs <= 0 {
			pyCopy.TimeoutMs = limits.TimeoutMs
		} else if pyCopy.TimeoutMs > MaxAllowedTimeoutMs {
			pyCopy.TimeoutMs = MaxAllowedTimeoutMs
		}
	}
	upCopy := clonePtr(def.API.Upstream)
	if upCopy != nil && def.API.Upstream.Headers != nil {
		upCopy.Headers = maps.Clone(def.API.Upstream.Headers)
	}
	cacheCopy := clonePtr(def.API.Cache)
	if cacheCopy != nil && cacheCopy.Enabled {
		if cacheCopy.TTLSeconds <= 0 {
			cacheCopy.TTLSeconds = 30
		} else if cacheCopy.TTLSeconds > 3600 {
			cacheCopy.TTLSeconds = 3600
		}
		if cacheCopy.MaxEntries <= 0 {
			cacheCopy.MaxEntries = 512
		} else if cacheCopy.MaxEntries > 4096 {
			cacheCopy.MaxEntries = 4096
		}
	}
	return &CapabilityIR{
		APIID: id, ToolName: strings.NewReplacer("-", "_", ".", "_", "/", "_", " ", "_").Replace(id),
		Name: def.API.Name, Desc: def.API.Description, Kind: kind, SideEffect: sideEffect,
		Method: method, Path: path, Toolset: def.API.Toolset, DataSource: def.API.DataSource,
		BusinessDomain: strings.TrimSpace(def.API.BusinessDomain),
		SQL:            def.SQL, Params: paramsCopy, Fields: fields, Limits: limits,
		Pagination: pagCopy, Agentic: agCopy, Upstream: upCopy, Python: pyCopy,
		Workflow: cloneWorkflow(def.API.Workflow), Cache: cacheCopy, Deprecated: def.API.Deprecated, SunsetAt: strings.TrimSpace(def.API.SunsetAt),
	}, nil
}

func normalizeFieldPermission(f FieldDef) (FieldPermission, error) {
	exp := strings.ToLower(strings.TrimSpace(f.Exposure))
	if exp == "deny" {
		return FieldDenied, nil
	}
	if f.Permission != "" {
		switch strings.ToLower(strings.TrimSpace(string(f.Permission))) {
		case "allowed":
			if exp == "mask" || f.Mask != "" {
				return FieldMasked, nil
			}
			return FieldAllowed, nil
		case "denied":
			return FieldDenied, nil
		case "masked":
			return FieldMasked, nil
		default:
			return "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("field %q has invalid permission %q", f.Name, f.Permission))
		}
	}
	if exp == "mask" || f.Mask != "" {
		return FieldMasked, nil
	}
	return FieldAllowed, nil
}

func ProjectEffectiveFields(ir *CapabilityIR, env string, bindingAllowed []string, rateLimitPerMin int) EffectiveContract {
	env = environment.Default(env)
	if ir == nil {
		return EffectiveContract{Environment: env, RateLimitPerMin: rateLimitPerMin, ExplicitFields: true}
	}
	var allowedSet map[string]bool
	if len(bindingAllowed) > 0 {
		allowedSet = make(map[string]bool, len(bindingAllowed))
		for _, name := range bindingAllowed {
			allowedSet[strings.ToLower(name)] = true
		}
	}
	effective := make([]FieldDef, 0, len(ir.Fields))
	var denied []string
	for _, f := range ir.Fields {
		if f.Permission == FieldDenied || (allowedSet != nil && !allowedSet[strings.ToLower(f.Name)]) {
			denied = append(denied, f.Name)
			continue
		}
		effective = append(effective, f)
	}
	return EffectiveContract{
		IR: ir, Environment: env, EffectiveFields: effective, DeniedFields: denied,
		ExplicitFields: len(ir.Fields) > 0 || len(bindingAllowed) > 0, RateLimitPerMin: rateLimitPerMin,
	}
}
