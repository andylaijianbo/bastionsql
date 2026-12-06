package contract

import (
	"github.com/bastionsql/bastionsql/internal/kernel/params"
)

// CapabilityKind enumerates supported execution backends in BastionSQL v1.0.
type CapabilityKind string

const (
	KindSQLRead      CapabilityKind = "sql-read"
	KindSQLWrite     CapabilityKind = "sql-write"
	KindHTTPUpstream CapabilityKind = "http-upstream"
)

// FieldPermission controls output field visibility.
type FieldPermission string

const (
	FieldAllowed FieldPermission = "Allowed"
	FieldDenied  FieldPermission = "Denied"
	FieldMasked  FieldPermission = "Masked"
)

// APIDefinition is the canonical authored definition ({api, sql, params, fields}).
type APIDefinition struct {
	API    APIMeta           `json:"api"`
	SQL    string            `json:"sql,omitempty"`
	Params []params.ParamDef `json:"params,omitempty"`
	Fields []FieldDef        `json:"fields,omitempty"`
}

type APIMeta struct {
	ID          string            `json:"id"`
	Name        string            `json:"name"`
	Description string            `json:"description,omitempty"`
	Kind        CapabilityKind    `json:"kind"`
	Toolset     string            `json:"toolset,omitempty"`
	Method      string            `json:"method"`
	Operation   string            `json:"operation,omitempty"`
	Path        string            `json:"path"`
	DataSource  string            `json:"dataSource,omitempty"`
	Pagination  *PaginationConfig `json:"pagination,omitempty"`
	Agentic     *AgenticConfig    `json:"agentic,omitempty"`
	Limits      LimitsConfig      `json:"limits"`
	Upstream    *UpstreamConfig   `json:"upstream,omitempty"`
}

type LimitsConfig struct {
	TimeoutMs      int `json:"timeoutMs,omitempty"`
	MaxRows        int `json:"maxRows,omitempty"`
	BatchThreshold int `json:"batchThreshold,omitempty"`
}

type OrderBySpec struct {
	Column    string `json:"column"`
	Direction string `json:"direction"`
}

type PaginationConfig struct {
	Mode            string        `json:"mode"`
	OrderBy         []OrderBySpec `json:"orderBy,omitempty"`
	DefaultPageSize int           `json:"defaultPageSize,omitempty"`
	MaxPageSize     int           `json:"maxPageSize,omitempty"`
}

type AgenticConfig struct {
	OBOEnabled  bool           `json:"oboEnabled"`
	OBORequired bool           `json:"oboRequired"`
	RowScope    *RowScopeSpec  `json:"rowScope,omitempty"`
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
}

// CapabilityIR is the single compiled contract source of truth used across
// HTTP execution, OpenAPI 3.1 catalogs, and MCP tool projections.
type CapabilityIR struct {
	APIID      string            `json:"apiId"`
	ToolName   string            `json:"toolName"`
	Name       string            `json:"name"`
	Desc       string            `json:"description,omitempty"`
	Kind       CapabilityKind    `json:"kind"`
	SideEffect string            `json:"sideEffect"` // "read" | "write"
	Method     string            `json:"method"`
	Path       string            `json:"path"`
	Toolset    string            `json:"toolset,omitempty"`
	DataSource string            `json:"dataSource,omitempty"`
	SQL        string            `json:"sql,omitempty"`
	Params     []params.ParamDef `json:"params,omitempty"`
	Fields     []FieldDef        `json:"fields,omitempty"`
	Limits     LimitsConfig      `json:"limits"`
	Pagination *PaginationConfig `json:"pagination,omitempty"`
	Agentic    *AgenticConfig    `json:"agentic,omitempty"`
}

// EffectiveContract represents CapabilityIR intersected with a consumer's AccessBinding.
type EffectiveContract struct {
	IR              *CapabilityIR `json:"ir"`
	Environment     string        `json:"environment"`
	EffectiveFields []FieldDef    `json:"effectiveFields"`
	DeniedFields    []string      `json:"deniedFields"`
	RateLimitPerMin int           `json:"rateLimitPerMin"`
}
