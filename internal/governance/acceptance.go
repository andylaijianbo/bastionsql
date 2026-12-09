package governance

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/store"
)

type AcceptanceChannelRunner interface {
	InvokeHTTP(ctx context.Context, env string, capIR *contract.CapabilityIR, params map[string]any, fields []string, oboUser *store.AccountRecord, dryRun bool) (int, map[string]any, error)
	InvokeMCP(ctx context.Context, env string, capIR *contract.CapabilityIR, params map[string]any, fields []string, oboUser *store.AccountRecord, dryRun bool) (bool, map[string]any, error)
}

type AcceptanceCase struct {
	Name          string         `json:"name"`
	Params        map[string]any `json:"params,omitempty"`
	Fields        []string       `json:"fields,omitempty"`
	OBOUserID     string         `json:"oboUserId,omitempty"`
	DryRun        bool           `json:"dryRun,omitempty"`
	ExpectOK      *bool          `json:"expectOk,omitempty"`
	ExpectMinRows int            `json:"expectMinRows,omitempty"`
	ExpectFields  []string       `json:"expectFields,omitempty"`
	ForbiddenCols []string       `json:"forbiddenFields,omitempty"`
}

type AcceptanceCaseResult struct {
	Name       string `json:"name"`
	Passed     bool   `json:"passed"`
	HTTPStatus int    `json:"httpStatus"`
	HTTPOK     bool   `json:"httpOk"`
	MCPOK      bool   `json:"mcpOk"`
	Error      string `json:"error,omitempty"`
}

type AcceptanceReport struct {
	ExecutedAt time.Time              `json:"executedAt"`
	Passed     bool                   `json:"passed"`
	Error      string                 `json:"error,omitempty"`
	Cases      []AcceptanceCaseResult `json:"cases"`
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
	wantOK := c.ExpectOK == nil || *c.ExpectOK
	if ok != wantOK {
		errMsg := fmt.Sprintf("expected ok=%v got ok=%v", wantOK, ok)
		if errObj, has := payload["error"]; has {
			b, _ := json.Marshal(errObj)
			errMsg += " (" + string(b) + ")"
		}
		return false, errMsg
	}
	if !wantOK {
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
	for _, rawRow := range rows {
		if m, isMap := rawRow.(map[string]any); isMap {
			for _, forbid := range c.ForbiddenCols {
				if _, exists := m[forbid]; exists {
					return false, fmt.Sprintf("forbidden column %q leaked into response row", forbid)
				}
			}
		}
	}
	if len(rows) > 0 {
		if first, isMap := rows[0].(map[string]any); isMap {
			for _, reqCol := range c.ExpectFields {
				if _, exists := first[reqCol]; !exists {
					return false, fmt.Sprintf("expected field %q missing from first row", reqCol)
				}
			}
		}
	}
	return true, ""
}
