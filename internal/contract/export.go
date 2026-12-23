package contract

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"strings"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/params"
)

func exportBasePath(c EffectiveContract) string {
	prefix := "/svc"
	if c.Environment != "" && c.Environment != "prod" {
		prefix += "/" + c.Environment
	}
	return prefix + c.IR.Path
}

func paramSample(p params.ParamDef) string {
	if p.Example != "" {
		return p.Example
	}
	if p.Default != nil {
		return fmt.Sprint(p.Default)
	}
	if len(p.Enum) > 0 {
		return p.Enum[0]
	}
	switch strings.ToUpper(p.Type) {
	case "INTEGER", "NUMBER", "NUMERIC":
		return "1"
	case "BOOLEAN":
		return "true"
	case "DATE":
		return "2026-01-01"
	case "TIMESTAMP":
		return "2026-01-01T00:00:00Z"
	default:
		return "<" + p.Name + ">"
	}
}

func bodySample(ir *CapabilityIR) string {
	body := map[string]any{}
	allowsBody := ir.Method != "GET" && ir.Method != "HEAD" && ir.Method != "DELETE"
	for _, p := range ir.Params {
		src := strings.ToLower(strings.TrimSpace(p.Source))
		if src == "" {
			src = map[bool]string{true: "body", false: "query"}[allowsBody]
		}
		if src != "body" || !allowsBody {
			continue
		}
		if p.Default != nil {
			body[p.Name] = p.Default
		} else if p.Example != "" {
			body[p.Name] = p.Example
		} else {
			body[p.Name] = "<" + p.Name + ">"
		}
	}
	if len(body) == 0 {
		return ""
	}
	raw, _ := json.MarshalIndent(body, "", "  ")
	return string(raw)
}

// BuildPostmanCollection renders the catalog as a Postman Collection v2.1
// document with collection-level bearer auth, baseUrl/token variables and one
// request per API. Importing it needs no manual authentication setup.
func BuildPostmanCollection(baseURL string, contracts []EffectiveContract) ([]byte, error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	items := make([]map[string]any, 0, len(contracts))
	for _, c := range contracts {
		if c.IR == nil {
			continue
		}
		ir := c.IR
		allowsBody := ir.Method != "GET" && ir.Method != "HEAD" && ir.Method != "DELETE"
		pathVars := map[string]bool{}
		var segments []string
		for _, seg := range strings.Split(strings.TrimPrefix(ir.Path, "/"), "/") {
			if name, ok := strings.CutPrefix(seg, ":"); ok {
				pathVars[name] = true
				segments = append(segments, ":"+name)
			} else {
				segments = append(segments, seg)
			}
		}
		var query []map[string]any
		var variables []map[string]any
		var headers []map[string]any
		headers = append(headers, map[string]any{"key": "Accept", "value": "application/json"})
		if c.Environment != "" {
			query = append(query, map[string]any{"key": "env", "value": c.Environment})
		}
		for _, p := range ir.Params {
			src := strings.ToLower(strings.TrimSpace(p.Source))
			if src == "" {
				src = map[bool]string{true: "query", false: "body"}[pathVars[p.Name] || allowsBody]
			}
			sample := paramSample(p)
			switch {
			case pathVars[p.Name] || src == "path":
				variables = append(variables, map[string]any{"key": p.Name, "value": sample})
			case src == "header":
				if strings.EqualFold(p.Name, "authorization") || strings.EqualFold(p.Name, "cookie") {
					continue
				}
				headers = append(headers, map[string]any{"key": p.Name, "value": sample})
			case src == "body" && allowsBody:
			default:
				query = append(query, map[string]any{"key": p.Name, "value": sample})
			}
		}
		if ir.Agentic != nil && ir.Agentic.OBOEnabled {
			headers = append(headers, map[string]any{"key": "X-Delegated-User-Token", "value": "{{oboToken}}"})
		}
		if ir.Kind == KindSQLWrite {
			headers = append(headers, map[string]any{"key": "Idempotency-Key", "value": "{{$guid}}"})
		}
		rawURL := "{{baseUrl}}" + exportBasePath(c)
		if len(query) > 0 {
			parts := make([]string, len(query))
			for i, q := range query {
				parts[i] = fmt.Sprintf("%s=%v", q["key"], q["value"])
			}
			rawURL += "?" + strings.Join(parts, "&")
		}
		urlObj := map[string]any{"raw": rawURL, "host": []string{"{{baseUrl}}"}, "path": append([]string{strings.TrimPrefix(strings.Split(exportBasePath(c), "/")[0], "/")}, segments...)}
		// Build full path segments from the consumer path.
		pathSegs := []string{"svc"}
		if c.Environment != "" && c.Environment != "prod" {
			pathSegs = append(pathSegs, c.Environment)
		}
		pathSegs = append(pathSegs, segments...)
		urlObj["path"] = pathSegs
		if len(query) > 0 {
			urlObj["query"] = query
		}
		if len(variables) > 0 {
			urlObj["variable"] = variables
		}
		request := map[string]any{
			"method": ir.Method,
			"header": headers,
			"url":    urlObj,
			"auth":   map[string]any{"type": "bearer", "bearer": []map[string]any{{"key": "token", "value": "{{token}}"}}},
		}
		if allowsBody {
			if sample := bodySample(ir); sample != "" {
				request["body"] = map[string]any{"mode": "raw", "raw": sample, "options": map[string]any{"raw": map[string]any{"language": "json"}}}
			}
		}
		items = append(items, map[string]any{
			"name":    fmt.Sprintf("%s %s", ir.Method, ir.Name),
			"request": request,
		})
	}
	doc := map[string]any{
		"info": map[string]any{
			"name":   "BastionSQL Consumer API Catalog",
			"schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
		},
		"auth": map[string]any{"type": "bearer", "bearer": []map[string]any{{"key": "token", "value": "{{token}}"}}},
		"variable": []map[string]any{
			{"key": "baseUrl", "value": baseURL},
			{"key": "token", "value": "<consumer token>"},
			{"key": "oboToken", "value": "<delegated user token>"},
		},
		"item": items,
	}
	return json.MarshalIndent(doc, "", "  ")
}

// BuildBrunoCollection returns a zip archive with a bruno.json manifest,
// environment variables and one .bru request file per API.
func BuildBrunoCollection(baseURL string, contracts []EffectiveContract) ([]byte, error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	write := func(name, content string) error {
		w, err := zw.Create(name)
		if err != nil {
			return err
		}
		_, err = w.Write([]byte(content))
		return err
	}
	if err := write("bruno.json", `{"version":"1","name":"BastionSQL Consumer API Catalog","type":"collection"}`); err != nil {
		return nil, err
	}
	if err := write("environments/Prod.bru", fmt.Sprintf("vars {\n  baseUrl: %s\n  token: <consumer token>\n}\n", baseURL)); err != nil {
		return nil, err
	}
	seq := 0
	for _, c := range contracts {
		if c.IR == nil {
			continue
		}
		seq++
		ir := c.IR
		allowsBody := ir.Method != "GET" && ir.Method != "HEAD" && ir.Method != "DELETE"
		pathVars := map[string]bool{}
		var segments []string
		for _, seg := range strings.Split(strings.TrimPrefix(ir.Path, "/"), "/") {
			if name, ok := strings.CutPrefix(seg, ":"); ok {
				pathVars[name] = true
				segments = append(segments, "{{"+name+"}}")
			} else {
				segments = append(segments, seg)
			}
		}
		var query []string
		if c.Environment != "" {
			query = append(query, "env="+c.Environment)
		}
		var headers []string
		headers = append(headers, "  Accept: application/json")
		var vars []string
		for _, p := range ir.Params {
			src := strings.ToLower(strings.TrimSpace(p.Source))
			sample := strings.ReplaceAll(paramSample(p), " ", "%20")
			switch {
			case pathVars[p.Name] || src == "path":
				vars = append(vars, fmt.Sprintf("  %s: %s", p.Name, sample))
			case src == "header":
				if strings.EqualFold(p.Name, "authorization") || strings.EqualFold(p.Name, "cookie") {
					continue
				}
				headers = append(headers, fmt.Sprintf("  %s: %s", p.Name, sample))
			case src == "body" && allowsBody:
			default:
				query = append(query, p.Name+"="+sample)
			}
		}
		if ir.Agentic != nil && ir.Agentic.OBOEnabled {
			headers = append(headers, "  X-Delegated-User-Token: {{oboToken}}")
		}
		if ir.Kind == KindSQLWrite {
			headers = append(headers, "  Idempotency-Key: {{$guid}}")
		}
		vars = append(vars, "  baseUrl: {{baseUrl}}", "  token: {{token}}")
		if ir.Agentic != nil && ir.Agentic.OBOEnabled {
			vars = append(vars, "  oboToken: <delegated user token>")
		}
		fullPath := strings.Join(append([]string{"{{baseUrl}}/svc"}, append(func() []string {
			if c.Environment != "" && c.Environment != "prod" {
				return []string{c.Environment}
			}
			return nil
		}(), segments...)...), "/")
		if len(query) > 0 {
			fullPath += "?" + strings.Join(query, "&")
		}
		var b strings.Builder
		fmt.Fprintf(&b, "meta {\n  name: %s %s\n  type: http\n  seq: %d\n}\n\n", ir.Method, ir.Name, seq)
		fmt.Fprintf(&b, "%s {\n  url: %s\n", strings.ToLower(ir.Method), fullPath)
		if sample := bodySample(ir); allowsBody && sample != "" {
			b.WriteString("  body: json\n")
		} else {
			b.WriteString("  body: none\n")
		}
		b.WriteString("  auth: bearer\n}\n\n")
		b.WriteString("auth:bearer {\n  token: {{token}}\n}\n\n")
		if len(headers) > 0 {
			b.WriteString("headers {\n" + strings.Join(headers, "\n") + "\n}\n\n")
		}
		if allowsBody && bodySample(ir) != "" {
			b.WriteString("body:json {\n" + bodySample(ir) + "\n}\n\n")
		}
		b.WriteString("vars:pre-request {\n" + strings.Join(vars, "\n") + "\n}\n")
		if err := write(fmt.Sprintf("%02d-%s-%s.bru", seq, strings.ToLower(ir.Method), safeFile(ir.APIID)), b.String()); err != nil {
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func safeFile(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	if b.Len() == 0 {
		return "api"
	}
	return b.String()
}

// ValidateExportFormat rejects unknown collection export formats.
func ValidateExportFormat(format string) error {
	switch strings.ToLower(strings.TrimSpace(format)) {
	case "", "postman", "bruno":
		return nil
	default:
		return berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported export format %q (use postman or bruno)", format))
	}
}
