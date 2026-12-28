package contract

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"

	berr "github.com/andylaijianbo/bastionsql/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/internal/kernel/params"
	"github.com/pb33f/libopenapi"
)

const (
	HeaderIdempotencyKey = "Idempotency-Key"
	HeaderApprovalTicket = "X-Approval-Ticket"
)

var colonSegRe = regexp.MustCompile(`/:([A-Za-z_][A-Za-z0-9_]*)`)

func BuildConsumerOpenAPI(serverURL string, contracts []EffectiveContract) ([]byte, error) {
	paths := make(map[string]any, len(contracts))
	for _, c := range contracts {
		if c.IR == nil {
			continue
		}
		fullPath := colonSegRe.ReplaceAllString(c.IR.Path, "/{$1}")
		if c.Environment != "" && c.Environment != "prod" {
			fullPath = "/" + c.Environment + fullPath
		}
		existing, _ := paths[fullPath].(map[string]any)
		if existing == nil {
			existing = make(map[string]any)
		}
		existing[strings.ToLower(c.IR.Method)] = buildOperationSpec(c)
		paths[fullPath] = existing
	}
	return json.Marshal(map[string]any{
		"openapi": "3.1.0",
		"info":    map[string]any{"title": "BastionSQL Consumer API Catalog", "version": "1.0.0"},
		"servers": []map[string]any{{"url": strings.TrimRight(serverURL, "/") + "/svc"}},
		"paths":   paths,
		"components": map[string]any{
			"securitySchemes": map[string]any{"bearerAuth": map[string]any{"type": "http", "scheme": "bearer"}},
			"schemas":         map[string]any{"Problem": problemSchema},
			"responses": map[string]any{"Problem": map[string]any{
				"description": "Error as RFC 9457 problem details; type links to the BASTION_* code in docs/errors.md.",
				"content":     map[string]any{"application/problem+json": map[string]any{"schema": map[string]any{"$ref": "#/components/schemas/Problem"}}},
			}},
		},
		"security": []map[string]any{{"bearerAuth": []string{}}},
	})
}

// problemSchema is the RFC 9457 error body written by httpx.WriteError.
var problemSchema = map[string]any{
	"type":     "object",
	"required": []string{"type", "title", "status", "code", "retryable"},
	"properties": map[string]any{
		"type":            map[string]any{"type": "string", "format": "uri"},
		"title":           map[string]any{"type": "string"},
		"status":          map[string]any{"type": "integer"},
		"detail":          map[string]any{"type": "string"},
		"instance":        map[string]any{"type": "string"},
		"code":            map[string]any{"type": "string", "description": "BASTION_* error code."},
		"retryable":       map[string]any{"type": "boolean"},
		"action":          map[string]any{"type": "string"},
		"remediationHint": map[string]any{"type": "string"},
		"traceId":         map[string]any{"type": "string"},
		"details":         map[string]any{"type": "object"},
		"error":           map[string]any{"type": "object", "description": "Deprecated pre-RFC 9457 envelope with the same fields."},
	},
}

func ValidateOpenAPI31(docBytes []byte) error {
	doc, err := libopenapi.NewDocument(docBytes)
	if err != nil {
		return berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid OpenAPI 3.1 document: %v", err))
	}
	if _, err := doc.BuildV3Model(); err != nil {
		return berr.New(berr.CodeValidationFailed, fmt.Sprintf("OpenAPI 3.1 model validation failed: %v", err))
	}
	return nil
}

func oapiParam(name, in string, required bool, schema map[string]any) map[string]any {
	return map[string]any{"name": name, "in": in, "required": required, "schema": schema}
}

func buildOperationSpec(c EffectiveContract) map[string]any {
	ir := c.IR
	var oapiParams []map[string]any
	bodyProps := make(map[string]any)
	var bodyReq []string
	allowsBody := ir.Method != "GET" && ir.Method != "HEAD" && ir.Method != "DELETE"

	for _, p := range ir.Params {
		src := strings.ToLower(strings.TrimSpace(p.Source))
		if src == "" {
			if allowsBody {
				src = "body"
			} else {
				src = "query"
			}
		}
		schema := ParamJSONSchema(p)
		if src == "body" && allowsBody {
			bodyProps[p.Name] = schema
			if p.Required {
				bodyReq = append(bodyReq, p.Name)
			}
			continue
		}
		if src == "body" {
			src = "query"
		}
		oapiParams = append(oapiParams, oapiParam(p.Name, src, p.Required || src == "path", schema))
	}
	strSchema := map[string]any{"type": "string"}
	if ir.Agentic != nil && ir.Agentic.OBOEnabled {
		oapiParams = append(oapiParams, oapiParam("X-Delegated-User-Token", "header", ir.Agentic.OBORequired, strSchema))
	}
	if ir.Kind == KindSQLWrite {
		ticket := oapiParam(HeaderApprovalTicket, "header", false, strSchema)
		ticket["description"] = "Required when the estimated affected row count exceeds the batch threshold."
		oapiParams = append(oapiParams, oapiParam(HeaderIdempotencyKey, "header", true, strSchema), ticket)
	}
	if ir.Pagination != nil && strings.EqualFold(ir.Pagination.Mode, "keyset") {
		oapiParams = append(oapiParams, oapiParam("cursor", "query", false, strSchema), oapiParam("pageSize", "query", false, map[string]any{"type": "integer"}))
	}
	if ir.Query != nil {
		for _, f := range ir.Query.Filters {
			schema := ParamJSONSchema(params.ParamDef{Name: f.Name, Type: f.Type, Enum: f.Enum})
			schema["description"] = "Filter operators: " + strings.Join(f.Operators, ", ") + ". Pass field_op=value (for example " + f.Name + "_gte=100) or prefix the value as op:value; a bare value defaults to eq. Use in:a,b for a list and between:a,b for a range."
			oapiParams = append(oapiParams, oapiParam(f.Name, "query", false, schema))
		}
		if ir.Query.Sort != nil {
			keys := make([]string, 0, len(ir.Query.Sort.Columns))
			for k := range ir.Query.Sort.Columns {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			desc := "Comma-separated sort keys, prefix - for descending (allowed: " + strings.Join(keys, ", ") + ")"
			if ir.Query.Sort.Default != "" {
				desc += "; default: " + ir.Query.Sort.Default
			}
			schema := map[string]any{"type": "string", "description": desc}
			oapiParams = append(oapiParams, oapiParam(ir.Query.Sort.Param, "query", false, schema))
		}
	}
	if len(c.EffectiveFields) > 0 {
		oapiParams = append(oapiParams, oapiParam("fields", "query", false, strSchema))
	}

	rowProps := make(map[string]any, len(c.EffectiveFields))
	for _, f := range c.EffectiveFields {
		rowProps[f.Name] = FieldJSONSchema(f)
	}
	opID := ir.ToolName
	if c.Environment != "" && c.Environment != "prod" {
		opID = c.Environment + "_" + opID
	}
	op := map[string]any{
		"operationId": opID, "summary": ir.Name, "description": ir.Desc,
		"responses": map[string]any{
			"default": map[string]any{"$ref": "#/components/responses/Problem"},
			"200": map[string]any{
				"description": "Governed execution response",
				"content": map[string]any{"application/json": map[string]any{"schema": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"data": map[string]any{"type": "array", "items": map[string]any{"type": "object", "properties": rowProps}},
						"meta": map[string]any{"type": "object"},
					},
				}}},
			},
		},
	}
	if len(oapiParams) > 0 {
		op["parameters"] = oapiParams
	}
	if ir.Kind == KindSQLWrite {
		op["responses"].(map[string]any)["202"] = map[string]any{
			"description": "BASTION_WRITE_APPROVAL_REQUIRED: the write did not run; retry with an approval ticket (X-Approval-Ticket) and the same Idempotency-Key.",
			"content":     map[string]any{"application/problem+json": map[string]any{"schema": map[string]any{"$ref": "#/components/schemas/Problem"}}},
		}
	}
	if ir.Deprecated {
		op["deprecated"] = true
	}
	if ir.SunsetAt != "" {
		op["x-sunset"] = ir.SunsetAt
	}
	if ir.Kind == KindStarlarkTransform {
		op["x-transform"] = "starlark"
	}
	if len(bodyProps) > 0 {
		rb := map[string]any{"type": "object", "properties": bodyProps}
		if len(bodyReq) > 0 {
			rb["required"] = bodyReq
		}
		op["requestBody"] = map[string]any{"required": len(bodyReq) > 0, "content": map[string]any{"application/json": map[string]any{"schema": rb}}}
	}
	return op
}

// ParamJSONSchema is the JSON Schema of one API parameter. OpenAPI and MCP
// tool input schemas both use it, so the two surfaces always agree with each
// other and with params.CoerceAndValidate.
func ParamJSONSchema(p params.ParamDef) map[string]any {
	t, format := "string", ""
	switch strings.ToUpper(strings.TrimSpace(p.Type)) {
	case "INTEGER":
		t = "integer"
	case "NUMBER", "NUMERIC":
		t = "number"
	case "BOOLEAN":
		t = "boolean"
	case "JSON":
		t = "object"
	case "UUID":
		format = "uuid"
	case "DATE":
		format = "date"
	case "TIMESTAMP":
		format = "date-time"
	}
	out := map[string]any{"type": t}
	if format != "" {
		out["format"] = format
	}
	if len(p.Enum) > 0 && t == "string" {
		out["enum"] = p.Enum
	}
	if p.Pattern != "" {
		out["pattern"] = p.Pattern
	}
	if p.Min != nil {
		out["minimum"] = *p.Min
	}
	if p.Max != nil {
		out["maximum"] = *p.Max
	}
	if p.MaxLength != nil {
		out["maxLength"] = *p.MaxLength
	}
	if p.Default != nil {
		out["default"] = p.Default
	}
	if p.Description != "" {
		out["description"] = p.Description
	}
	if p.Example != "" {
		out["examples"] = []string{p.Example}
	}
	return out
}

// FieldJSONSchema is the JSON Schema of one response field, shared by
// OpenAPI and MCP tool output schemas.
func FieldJSONSchema(f FieldDef) map[string]any {
	out := fieldTypeSchema(f)
	if f.Description != "" {
		out["description"] = f.Description
	}
	return out
}

func fieldTypeSchema(f FieldDef) map[string]any {
	if f.Permission == FieldMasked || f.Mask != "" {
		return map[string]any{"type": []string{"string", "null"}}
	}
	switch strings.ToUpper(strings.TrimSpace(f.Type)) {
	case "INTEGER", "BIGINT":
		return map[string]any{"type": []string{"integer", "string", "null"}}
	case "NUMBER", "NUMERIC", "REAL", "DOUBLE":
		return map[string]any{"type": []string{"number", "string", "null"}}
	case "BOOLEAN":
		return map[string]any{"type": []string{"boolean", "null"}}
	case "JSON", "JSONB":
		return map[string]any{"type": []string{"object", "array", "null"}}
	default:
		return map[string]any{"type": []string{"string", "null"}}
	}
}
