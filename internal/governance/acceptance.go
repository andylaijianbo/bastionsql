package governance

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"regexp"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

type AcceptanceChannelRunner interface {
	InvokeHTTP(ctx context.Context, env string, capIR *contract.CapabilityIR, params map[string]any, fields []string, oboUser *store.AccountRecord, dryRun bool) (int, map[string]any, error)
	InvokeMCP(ctx context.Context, env string, capIR *contract.CapabilityIR, params map[string]any, fields []string, oboUser *store.AccountRecord, dryRun bool) (bool, map[string]any, error)
}

type AcceptanceCase struct {
	Name            string            `json:"name"`
	Params          map[string]any    `json:"params,omitempty"`
	Fields          []string          `json:"fields,omitempty"`
	OBOUserID       string            `json:"oboUserId,omitempty"`
	DryRun          bool              `json:"dryRun,omitempty"`
	ExpectOK        *bool             `json:"expectOk,omitempty"`
	ExpectErrorCode string            `json:"expectErrorCode,omitempty"`
	ExpectValues    map[string]any    `json:"expectValues,omitempty"`
	ExpectTypes     map[string]string `json:"expectTypes,omitempty"`
	ExpectMasked    map[string]string `json:"expectMasked,omitempty"`
	ExpectMinRows   int               `json:"expectMinRows,omitempty"`
	ExpectFields    []string          `json:"expectFields,omitempty"`
	ForbiddenCols   []string          `json:"forbiddenFields,omitempty"`
}

type AcceptanceCaseResult struct {
	HTTPPassed *bool  `json:"httpPassed,omitempty"`
	MCPPassed  *bool  `json:"mcpPassed,omitempty"`
	Name       string `json:"name"`
	Passed     bool   `json:"passed"`
	HTTPStatus int    `json:"httpStatus"`
	HTTPOK     bool   `json:"httpOk"`
	MCPOK      bool   `json:"mcpOk"`
	Error      string `json:"error,omitempty"`
}

type AcceptanceReport struct {
	Dependencies []WorkflowDependency   `json:"dependencies,omitempty"`
	ExecutedAt   time.Time              `json:"executedAt"`
	Passed       bool                   `json:"passed"`
	Error        string                 `json:"error,omitempty"`
	Cases        []AcceptanceCaseResult `json:"cases"`
}

func parseAcceptanceCases(rawJSON string) ([]AcceptanceCase, error) {
	if s := strings.TrimSpace(rawJSON); s == "" || s == "[]" || s == "null" {
		return nil, nil
	} else {
		var out []AcceptanceCase
		if err := json.Unmarshal([]byte(s), &out); err != nil {
			return nil, fmt.Errorf("invalid acceptanceCases JSON: %w", err)
		}
		return out, nil
	}
}

func evaluatePayloadAssertions(c AcceptanceCase, ok bool, payload map[string]any) (bool, string) {
	wantOK := c.ExpectErrorCode == ""
	if c.ExpectOK != nil {
		wantOK = *c.ExpectOK
	}
	if wantOK && c.ExpectErrorCode != "" {
		return false, "expectErrorCode conflicts with expectOk=true"
	}
	if ok != wantOK {
		errMsg := fmt.Sprintf("expected ok=%v got ok=%v", wantOK, ok)
		if errObj, has := payload["error"]; has {
			b, _ := json.Marshal(errObj)
			errMsg += " (" + string(b) + ")"
		}
		return false, errMsg
	}
	if !wantOK {
		if c.ExpectErrorCode != "" {
			code := acceptanceErrorCode(payload)
			if code != c.ExpectErrorCode {
				return false, fmt.Sprintf("expected business error %s, got %q", c.ExpectErrorCode, code)
			}
		}
		return true, ""
	}
	rows, _ := payload["data"].([]any)
	if rows == nil {
		if m, has := payload["data"].(map[string]any); has {
			rows, _ = m["rows"].([]any)
		}
	}
	if len(rows) < c.ExpectMinRows {
		return false, fmt.Sprintf("expected >= %d row(s), got %d", c.ExpectMinRows, len(rows))
	}
	if len(c.ExpectFields)+len(c.ExpectValues)+len(c.ExpectTypes)+len(c.ExpectMasked) > 0 && len(rows) == 0 {
		return false, "expected fields but no rows were returned"
	}
	for i, rawRow := range rows {
		row, ok := rawRow.(map[string]any)
		if !ok {
			return false, "expected a result row object"
		}
		for _, forbid := range c.ForbiddenCols {
			if _, exists := row[forbid]; exists {
				return false, fmt.Sprintf("forbidden column %q leaked into response row", forbid)
			}
		}
		for _, required := range c.ExpectFields {
			if _, exists := row[required]; !exists {
				return false, fmt.Sprintf("expected field %q missing from response row", required)
			}
		}
		for field, want := range c.ExpectValues {
			if value, exists := row[field]; !exists || !reflect.DeepEqual(value, want) {
				return false, fmt.Sprintf("row %d field %q differs from the expected value", i+1, field)
			}
		}
		for field, want := range c.ExpectTypes {
			value, exists := row[field]
			if !exists || !matchesJSONType(value, want) {
				return false, fmt.Sprintf("row %d field %q must have JSON type %q", i+1, field, want)
			}
		}
		for field, mask := range c.ExpectMasked {
			value, ok := row[field].(string)
			pattern := maskPatterns[mask]
			if !ok || pattern == nil || !pattern.MatchString(value) {
				return false, fmt.Sprintf("row %d field %q does not match the %q mask", i+1, field, mask)
			}
		}
	}
	return true, ""
}

func acceptanceErrorCode(payload map[string]any) string {
	switch e := payload["error"].(type) {
	case *berr.BastionError:
		return e.Code
	case map[string]any:
		code, _ := e["code"].(string)
		return code
	}
	remediation, _ := payload["remediation"].(map[string]any)
	code, _ := remediation["code"].(string)
	return code
}

func matchesJSONType(value any, want string) bool {
	switch v := value.(type) {
	case nil:
		return want == "null"
	case float64:
		return want == "number" || want == "integer" && math.Trunc(v) == v
	case string:
		return want == "string"
	case bool:
		return want == "boolean"
	case []any:
		return want == "array"
	case map[string]any:
		return want == "object"
	default:
		return false
	}
}

// Check the observable output independently from the implementation of the mask.
var maskPatterns = map[string]*regexp.Regexp{
	"redact":  regexp.MustCompile(`^\*\*\*$`),
	"email":   regexp.MustCompile(`^[^@*]\*\*\*@[^@[:space:]]+$`),
	"phone":   regexp.MustCompile(`^\*\*\*.{4}$`),
	"hash":    regexp.MustCompile(`^sha256:[0-9a-f]{12}$`),
	"partial": regexp.MustCompile(`^.\*\*\*(.|@[^@[:space:]]+)$`),
}
