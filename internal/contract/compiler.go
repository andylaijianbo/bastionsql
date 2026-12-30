package contract

import (
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
)

// Execution limits. A contract without its own limit gets the default; the
// compiler applies them, and executors fall back to the same values when
// called without a compiled contract.
const (
	MaxAllowedTimeoutMs     = 120_000
	MaxAllowedRows          = 10_000
	DefaultTimeoutMs        = 3000
	DefaultMaxRows          = 100
	DefaultBatchThreshold   = 100
	DefaultStarlarkMaxSteps = 200_000
	MaxStarlarkSteps        = 2_000_000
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
		if kind == KindSQLWrite {
			method = "POST"
		} else {
			method = "GET"
		}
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
	case KindStarlarkTransform:
		if def.API.Starlark == nil || strings.TrimSpace(def.API.Starlark.Script) == "" {
			return nil, berr.New(berr.CodeValidationFailed, "starlark-transform APIs require starlark.script")
		}
		if strings.TrimSpace(def.SQL) == "" {
			return nil, berr.New(berr.CodeValidationFailed, "starlark-transform APIs require a read-only SQL source")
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
	limits.TimeoutMs = min(EffectiveTimeoutMs(limits.TimeoutMs), MaxAllowedTimeoutMs)
	limits.MaxRows = min(EffectiveMaxRows(limits.MaxRows), MaxAllowedRows)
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
		pagCopy.KeyColumns = append([]string(nil), def.API.Pagination.KeyColumns...)
		if strings.EqualFold(pagCopy.Mode, "keyset") {
			if err := normalizeKeysetPagination(pagCopy); err != nil {
				return nil, err
			}
		}
	}
	agCopy := clonePtr(def.API.Agentic)
	if agCopy != nil {
		agCopy.RowScope = clonePtr(def.API.Agentic.RowScope)
	}
	queryCopy, err := normalizeQueryConfig(kind, def, fields)
	if err != nil {
		return nil, err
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
	slCopy := clonePtr(def.API.Starlark)
	if slCopy != nil {
		if strings.TrimSpace(slCopy.Script) == "" || len(slCopy.Script) > 64*1024 {
			return nil, berr.New(berr.CodeValidationFailed, "starlark.script must be between 1 and 65536 bytes")
		}
		if slCopy.MaxSteps <= 0 {
			slCopy.MaxSteps = DefaultStarlarkMaxSteps
		} else if slCopy.MaxSteps > MaxStarlarkSteps {
			slCopy.MaxSteps = MaxStarlarkSteps
		}
		if slCopy.TimeoutMs <= 0 {
			slCopy.TimeoutMs = limits.TimeoutMs
		} else if slCopy.TimeoutMs > MaxAllowedTimeoutMs {
			slCopy.TimeoutMs = MaxAllowedTimeoutMs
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
		APIID: id, ToolName: text.MCPToolName(id),
		Name: def.API.Name, Desc: def.API.Description, Kind: kind, SideEffect: sideEffect,
		Method: method, Path: path, Toolset: def.API.Toolset, DataSource: def.API.DataSource,
		BusinessDomain: strings.TrimSpace(def.API.BusinessDomain),
		SQL:            def.SQL, Params: paramsCopy, Fields: fields, Limits: limits,
		Pagination: pagCopy, Agentic: agCopy, Query: queryCopy, Upstream: upCopy, Python: pyCopy, Starlark: slCopy,
		Workflow: cloneWorkflow(def.API.Workflow), Cache: cacheCopy, Deprecated: def.API.Deprecated, SunsetAt: strings.TrimSpace(def.API.SunsetAt),
	}, nil
}

var queryIdentRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)

func normalizeKeysetPagination(pag *PaginationConfig) error {
	if len(pag.OrderBy) == 0 {
		return berr.New(berr.CodeValidationFailed, "keyset pagination requires at least one orderBy column")
	}
	seenOrder := make(map[string]bool, len(pag.OrderBy))
	for i, ob := range pag.OrderBy {
		col := strings.TrimSpace(ob.Column)
		if !queryIdentRe.MatchString(col) {
			return berr.New(berr.CodeValidationFailed, fmt.Sprintf("pagination.orderBy[%d].column %q must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$", i, ob.Column))
		}
		low := strings.ToLower(col)
		if seenOrder[low] {
			return berr.New(berr.CodeValidationFailed, fmt.Sprintf("duplicate pagination.orderBy column %q", col))
		}
		seenOrder[low] = true
		switch strings.ToLower(strings.TrimSpace(ob.Direction)) {
		case "", "asc", "desc":
		default:
			return berr.New(berr.CodeValidationFailed, fmt.Sprintf("pagination.orderBy column %q has invalid direction %q; use ASC or DESC", col, ob.Direction))
		}
	}
	seenKey := make(map[string]bool, len(pag.KeyColumns))
	keys := make([]string, 0, len(pag.KeyColumns))
	for _, raw := range pag.KeyColumns {
		col := strings.TrimSpace(raw)
		if !queryIdentRe.MatchString(col) {
			return berr.New(berr.CodeValidationFailed, fmt.Sprintf("pagination.keyColumns entry %q must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$", raw))
		}
		low := strings.ToLower(col)
		if seenKey[low] {
			continue
		}
		seenKey[low] = true
		keys = append(keys, col)
	}
	pag.KeyColumns = keys
	return nil
}

func normalizeQueryConfig(kind CapabilityKind, def APIDefinition, fields []FieldDef) (*QueryConfig, error) {
	cfg := def.API.Query
	if cfg == nil {
		return nil, nil
	}
	if kind != KindSQLRead && kind != KindPythonTransform && kind != KindStarlarkTransform {
		return nil, berr.New(berr.CodeValidationFailed, "query filters and sort are only supported for SQL-backed read APIs")
	}
	restricted := make(map[string]bool, len(fields))
	for _, f := range fields {
		if f.Permission == FieldDenied || f.Permission == FieldMasked || f.Mask != "" {
			restricted[strings.ToLower(strings.TrimSpace(f.Name))] = true
		}
	}
	checkColumn := func(label, col string) error {
		if restricted[strings.ToLower(col)] {
			return berr.New(berr.CodeValidationFailed, fmt.Sprintf("%s column %q is masked or denied and cannot be exposed through query filters or sorting", label, col))
		}
		return nil
	}
	if cfg.Sort != nil && def.API.Pagination != nil && strings.EqualFold(strings.TrimSpace(def.API.Pagination.Mode), "keyset") {
		return nil, berr.New(berr.CodeValidationFailed, "query.sort cannot be combined with keyset pagination; keyset orderBy defines result order")
	}
	reserved := map[string]bool{"cursor": true, "pagesize": true, "fields": true}
	for _, p := range def.Params {
		reserved[strings.ToLower(p.Name)] = true
	}
	out := &QueryConfig{}
	seen := make(map[string]bool, len(cfg.Filters))
	for i, f := range cfg.Filters {
		name := strings.TrimSpace(f.Name)
		if !queryIdentRe.MatchString(name) {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("query.filters[%d].name %q must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$", i, f.Name))
		}
		if reserved[strings.ToLower(name)] {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("query filter %q conflicts with a declared parameter or reserved query key", name))
		}
		if seen[strings.ToLower(name)] {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("duplicate query filter %q", name))
		}
		seen[strings.ToLower(name)] = true
		col := strings.TrimSpace(f.Column)
		if !queryIdentRe.MatchString(col) {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("query filter %q has invalid column %q", name, f.Column))
		}
		if err := checkColumn("query filter "+name, col); err != nil {
			return nil, err
		}
		typ := strings.ToUpper(strings.TrimSpace(f.Type))
		if typ == "" {
			typ = "STRING"
		}
		if !params.ValidTypes[typ] {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("query filter %q has unsupported type %q", name, f.Type))
		}
		ops := f.Operators
		if len(ops) == 0 {
			ops = []string{"eq"}
		}
		normalized := make([]string, 0, len(ops))
		seenOps := make(map[string]bool, len(ops))
		for _, op := range ops {
			low := strings.ToLower(strings.TrimSpace(op))
			if !IsQueryFilterOperator(low) {
				return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("query filter %q has unsupported operator %q", name, op))
			}
			if seenOps[low] {
				continue
			}
			seenOps[low] = true
			normalized = append(normalized, low)
		}
		if seenOps["like"] && (typ == "INTEGER" || typ == "NUMBER" || typ == "NUMERIC" || typ == "BOOLEAN" || typ == "JSON") {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("query filter %q cannot use the like operator with type %s", name, typ))
		}
		maxValues := f.MaxValues
		if maxValues <= 0 {
			maxValues = 50
		} else if maxValues > 100 {
			maxValues = 100
		}
		enum := append([]string(nil), f.Enum...)
		out.Filters = append(out.Filters, FilterField{Name: name, Column: col, Type: typ, Operators: normalized, Enum: enum, MaxValues: maxValues})
	}
	if cfg.Sort != nil {
		sortCfg := *cfg.Sort
		sortCfg.Param = strings.TrimSpace(sortCfg.Param)
		if sortCfg.Param == "" {
			sortCfg.Param = "sort"
		}
		if !queryIdentRe.MatchString(sortCfg.Param) {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("query.sort.param %q is not a valid parameter name", cfg.Sort.Param))
		}
		if reserved[strings.ToLower(sortCfg.Param)] {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("query.sort.param %q conflicts with a declared parameter or reserved query key", sortCfg.Param))
		}
		if len(sortCfg.Columns) == 0 {
			return nil, berr.New(berr.CodeValidationFailed, "query.sort.columns must declare at least one sortable key")
		}
		cols := make(map[string]string, len(sortCfg.Columns))
		for key, col := range sortCfg.Columns {
			k, c := strings.TrimSpace(key), strings.TrimSpace(col)
			if !queryIdentRe.MatchString(k) || !queryIdentRe.MatchString(c) {
				return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("query.sort key %q or column %q is not a valid identifier", key, col))
			}
			if err := checkColumn("query.sort "+k, c); err != nil {
				return nil, err
			}
			cols[k] = c
		}
		sortCfg.Columns = cols
		if sortCfg.MaxKeys <= 0 {
			sortCfg.MaxKeys = 3
		} else if sortCfg.MaxKeys > 10 {
			sortCfg.MaxKeys = 10
		}
		sortCfg.Default = strings.TrimSpace(sortCfg.Default)
		if sortCfg.Default != "" {
			keys := text.SplitCSV(sortCfg.Default)
			if len(keys) > sortCfg.MaxKeys {
				return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("query.sort.default lists %d keys, maxKeys is %d", len(keys), sortCfg.MaxKeys))
			}
			for _, k := range keys {
				name := strings.TrimLeft(strings.TrimSpace(k), "+-")
				if cols[name] == "" {
					return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("query.sort.default references undeclared sort key %q", name))
				}
			}
		}
		out.Sort = &sortCfg
	}
	if len(out.Filters) == 0 && out.Sort == nil {
		return nil, nil
	}
	return out, nil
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
