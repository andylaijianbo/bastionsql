package contract

import "github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"

type CapabilityKind string

const (
	KindWorkflow          CapabilityKind = "workflow"
	KindSQLRead           CapabilityKind = "sql-read"
	KindSQLWrite          CapabilityKind = "sql-write"
	KindHTTPUpstream      CapabilityKind = "http-upstream"
	KindPythonTransform   CapabilityKind = "python-transform"
	KindStarlarkTransform CapabilityKind = "starlark-transform"
)

// DatasourceDialects returns the canonical UI/API selectable datasource
// dialect names in display order.
func DatasourceDialects() []string {
	return []string{
		"postgres",
		"mysql",
		"sqlite",
		"starrocks",
		"doris",
		"clickhouse",
		"trino",
		"sqlserver",
		"oracle",
		"http_upstream",
	}
}

// QueryFilterOperators returns the canonical declarative filter operators
// supported by CapabilityIR query whitelists.
func QueryFilterOperators() []string {
	return []string{"eq", "ne", "gt", "gte", "lt", "lte", "in", "like", "between", "isnull", "notnull"}
}

// IsQueryFilterOperator reports whether op is a canonical query filter operator.
func IsQueryFilterOperator(op string) bool {
	switch op {
	case "eq", "ne", "gt", "gte", "lt", "lte", "in", "like", "between", "isnull", "notnull":
		return true
	default:
		return false
	}
}

// PythonTransformConfig declares a read-only SQL query whose rows are passed
// through a Python transform running in an isolated sandbox process.
type PythonTransformConfig struct {
	Script      string `json:"script"`
	MaxMemoryMB int    `json:"maxMemoryMB,omitempty"`
	TimeoutMs   int    `json:"timeoutMs,omitempty"`
}

// StarlarkTransformConfig declares a read-only SQL query whose rows are passed
// through an embedded zero-IO Starlark transform.
type StarlarkTransformConfig struct {
	Script    string `json:"script"`
	MaxSteps  int    `json:"maxSteps,omitempty"`
	TimeoutMs int    `json:"timeoutMs,omitempty"`
}

type FieldPermission string

const (
	FieldAllowed FieldPermission = "Allowed"
	FieldDenied  FieldPermission = "Denied"
	FieldMasked  FieldPermission = "Masked"
)

type APIDefinition struct {
	API    APIMeta           `json:"api"`
	SQL    string            `json:"sql,omitempty"`
	Params []params.ParamDef `json:"params,omitempty"`
	Fields []FieldDef        `json:"fields,omitempty"`
}

type CacheConfig struct {
	Enabled    bool `json:"enabled"`
	TTLSeconds int  `json:"ttlSeconds,omitempty"`
	MaxEntries int  `json:"maxEntries,omitempty"`
}

type APIMeta struct {
	Workflow       *WorkflowConfig          `json:"workflow,omitempty"`
	ID             string                   `json:"id"`
	Name           string                   `json:"name"`
	Description    string                   `json:"description,omitempty"`
	Kind           CapabilityKind           `json:"kind"`
	Toolset        string                   `json:"toolset,omitempty"`
	BusinessDomain string                   `json:"businessDomain,omitempty"`
	Method         string                   `json:"method"`
	Operation      string                   `json:"operation,omitempty"`
	Path           string                   `json:"path"`
	DataSource     string                   `json:"dataSource,omitempty"`
	Pagination     *PaginationConfig        `json:"pagination,omitempty"`
	Agentic        *AgenticConfig           `json:"agentic,omitempty"`
	Query          *QueryConfig             `json:"query,omitempty"`
	Limits         LimitsConfig             `json:"limits"`
	Upstream       *UpstreamConfig          `json:"upstream,omitempty"`
	Python         *PythonTransformConfig   `json:"python,omitempty"`
	Starlark       *StarlarkTransformConfig `json:"starlark,omitempty"`
	Cache          *CacheConfig             `json:"cache,omitempty"`
	Deprecated     bool                     `json:"deprecated,omitempty"`
	SunsetAt       string                   `json:"sunsetAt,omitempty"`
}

type LimitsConfig struct {
	TimeoutMs      int `json:"timeoutMs,omitempty"`
	MaxRows        int `json:"maxRows,omitempty"`
	BatchThreshold int `json:"batchThreshold,omitempty"`
}

// EffectiveTimeoutMs applies the runtime fallback. Compilation separately caps authored limits.
func EffectiveTimeoutMs(ms int) int {
	if ms <= 0 {
		return DefaultTimeoutMs
	}
	return ms
}

// EffectiveMaxRows applies the runtime fallback without capping internal queries.
func EffectiveMaxRows(rows int) int {
	if rows <= 0 {
		return DefaultMaxRows
	}
	return rows
}

type OrderBySpec struct {
	Column    string `json:"column"`
	Direction string `json:"direction"`
}

type PaginationConfig struct {
	Mode            string        `json:"mode"`
	OrderBy         []OrderBySpec `json:"orderBy,omitempty"`
	KeyColumns      []string      `json:"keyColumns,omitempty"`
	DefaultPageSize int           `json:"defaultPageSize,omitempty"`
	MaxPageSize     int           `json:"maxPageSize,omitempty"`
}

type AgenticConfig struct {
	OBOEnabled  bool          `json:"oboEnabled"`
	OBORequired bool          `json:"oboRequired"`
	RowScope    *RowScopeSpec `json:"rowScope,omitempty"`
}

// QueryConfig declares a whitelist of filters and sort keys consumers may pass
// at request time. Values are always bound as parameters; request values can
// only choose a declared column and operator, never inject SQL.
type QueryConfig struct {
	Filters []FilterField `json:"filters,omitempty"`
	Sort    *SortConfig   `json:"sort,omitempty"`
}

type FilterField struct {
	Name      string   `json:"name"`
	Column    string   `json:"column"`
	Type      string   `json:"type,omitempty"`
	Operators []string `json:"operators,omitempty"`
	Enum      []string `json:"enum,omitempty"`
	MaxValues int      `json:"maxValues,omitempty"`
}

type SortConfig struct {
	Param   string            `json:"param,omitempty"`
	Columns map[string]string `json:"columns"`
	Default string            `json:"default,omitempty"`
	MaxKeys int               `json:"maxKeys,omitempty"`
}

type RowScopeSpec struct {
	DepartmentColumn string `json:"departmentColumn,omitempty"`
	RegionColumn     string `json:"regionColumn,omitempty"`
}

type UpstreamConfig struct {
	URL     string            `json:"url"`
	Method  string            `json:"method,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
}

type FieldDef struct {
	Name       string          `json:"name"`
	Type       string          `json:"type"`
	Permission FieldPermission `json:"permission"`
	Mask       string          `json:"mask,omitempty"`
	Sensitive  bool            `json:"sensitive,omitempty"`
	Exposure   string          `json:"exposure,omitempty"`
	// Description is published in OpenAPI and MCP tool output schemas.
	Description string `json:"description,omitempty"`
}

type CapabilityIR struct {
	Workflow       *WorkflowConfig          `json:"workflow,omitempty"`
	APIID          string                   `json:"apiId"`
	ToolName       string                   `json:"toolName"`
	Name           string                   `json:"name"`
	Desc           string                   `json:"description,omitempty"`
	Kind           CapabilityKind           `json:"kind"`
	SideEffect     string                   `json:"sideEffect"`
	Method         string                   `json:"method"`
	Path           string                   `json:"path"`
	Toolset        string                   `json:"toolset,omitempty"`
	BusinessDomain string                   `json:"businessDomain,omitempty"`
	DataSource     string                   `json:"dataSource,omitempty"`
	SQL            string                   `json:"sql,omitempty"`
	Params         []params.ParamDef        `json:"params,omitempty"`
	Fields         []FieldDef               `json:"fields,omitempty"`
	Limits         LimitsConfig             `json:"limits"`
	Pagination     *PaginationConfig        `json:"pagination,omitempty"`
	Agentic        *AgenticConfig           `json:"agentic,omitempty"`
	Query          *QueryConfig             `json:"query,omitempty"`
	Upstream       *UpstreamConfig          `json:"upstream,omitempty"`
	Python         *PythonTransformConfig   `json:"python,omitempty"`
	Starlark       *StarlarkTransformConfig `json:"starlark,omitempty"`
	Cache          *CacheConfig             `json:"cache,omitempty"`
	Deprecated     bool                     `json:"deprecated,omitempty"`
	SunsetAt       string                   `json:"sunsetAt,omitempty"`
}

type EffectiveContract struct {
	IR              *CapabilityIR `json:"ir"`
	Environment     string        `json:"environment"`
	EffectiveFields []FieldDef    `json:"effectiveFields"`
	DeniedFields    []string      `json:"deniedFields"`
	ExplicitFields  bool          `json:"explicitFields"`
	RateLimitPerMin int           `json:"rateLimitPerMin"`
}
