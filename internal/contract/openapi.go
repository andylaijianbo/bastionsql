package contract

import (
	"encoding/json"
	"fmt"
	"strings"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/params"
	"github.com/pb33f/libopenapi"
)

// BuildConsumerOpenAPI emits a consumer-scoped OpenAPI 3.1.0 document containing
// only the APIs and non-denied fields authorized for that consumer, validated by libopenapi.
func BuildConsumerOpenAPI(serverURL string, contracts []EffectiveContract) ([]byte, error) {
	paths := make(map[string]any, len(contracts))
	for _, c := range contracts {
		if c.IR == nil {
			continue
		}
		methodKey := strings.ToLower(c.IR.Method)
		op := buildOperationSpec(c)

		fullPath := c.IR.Path
		existing, ok := paths[fullPath].(map[string]any)
		if !ok {
			existing = make(map[string]any)
		}
		existing[methodKey] = op
		paths[fullPath] = existing
	}

	spec := map[string]any{
		"openapi": "3.1.0",
		"info": map[string]any{
			"title":   "BastionSQL Consumer API Catalog",
			"version": "1.0.0",
		},
		"servers": []map[string]any{
			{"url": strings.TrimRight(serverURL, "/") + "/svc"},
		},
		"paths": paths,
		"components": map[string]any{
			"securitySchemes": map[string]any{
				"bearerAuth": map[string]any{
					"type":   "http",
					"scheme": "bearer",
				},
			},
		},
		"security": []map[string]any{
			{"bearerAuth": []string{}},
		},
	}

	raw, err := json.MarshalIndent(spec, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("marshal openapi 3.1 spec: %w", err)
	}
	if err := ValidateOpenAPI31(raw); err != nil {
		return nil, err
	}
	return raw, nil
}

// ValidateOpenAPI31 parses and validates an OpenAPI 3.1 document via libopenapi.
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

func buildOperationSpec(c EffectiveContract) map[string]any {
	ir := c.IR
	var oapiParams []map[string]any
	var bodyProps = make(map[string]any)
	var bodyReq []string

	for _, p := range ir.Params {
		src := strings.ToLower(strings.TrimSpace(p.Source))
		if src == "" {
			if ir.Method == "GET" || ir.Method == "HEAD" {
				src = "query"
			} else {
				src = "body"
			}
		}
		schema := paramJSONSchema(p)
		if src == "body" {
			bodyProps[p.Name] = schema
			if p.Required {
				bodyReq = append(bodyReq, p.Name)
			}
			continue
		}
		oapiParams = append(oapiParams, map[string]any{
			"name":     p.Name,
			"in":       src,
			"required": p.Required || src == "path",
			"schema":   schema,
		})
	}

	rowProps := make(map[string]any, len(c.EffectiveFields))
	for _, f := range c.EffectiveFields {
		rowProps[f.Name] = fieldJSONSchema(f)
	}

	op := map[string]any{
		"operationId": ir.ToolName,
		"summary":     ir.Name,
		"description": ir.Desc,
		"responses": map[string]any{
			"200": map[string]any{
				"description": "Governed execution response",
				"content": map[string]any{
					"application/json": map[string]any{
						"schema": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"data": map[string]any{
									"type": "array",
									"items": map[string]any{
										"type":       "object",
										"properties": rowProps,
									},
								},
								"meta": map[string]any{
									"type": "object",
								},
							},
						},
					},
				},
			},
		},
	}

	if len(oapiParams) > 0 {
		op["parameters"] = oapiParams
	}
	if len(bodyProps) > 0 {
		reqBodySchema := map[string]any{
			"type":       "object",
			"properties": bodyProps,
		}
		if len(bodyReq) > 0 {
			reqBodySchema["required"] = bodyReq
		}
		op["requestBody"] = map[string]any{
			"required": len(bodyReq) > 0,
			"content": map[string]any{
				"application/json": map[string]any{
					"schema": reqBodySchema,
				},
			},
		}
	}
	return op
}

func paramJSONSchema(p params.ParamDef) map[string]any {
	t := "string"
	switch strings.ToUpper(strings.TrimSpace(p.Type)) {
	case "INTEGER":
		t = "integer"
	case "NUMBER", "NUMERIC":
		t = "number"
	case "BOOLEAN":
		t = "boolean"
	case "JSON":
		t = "object"
	}
	out := map[string]any{"type": t}
	if len(p.Enum) > 0 {
		out["enum"] = p.Enum
	}
	if p.Pattern != "" {
		out["pattern"] = p.Pattern
	}
	return out
}

func fieldJSONSchema(f FieldDef) map[string]any {
	if strings.EqualFold(string(f.Permission), string(FieldMasked)) || f.Mask != "" {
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
