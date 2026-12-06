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

// AcceptanceChannelRunner executes a compiled candidate CapabilityIR across real HTTP and MCP surfaces.
// Implemented in internal/app to avoid governance <-> surface circular package dependencies.
type AcceptanceChannelRunner interface {
	InvokeHTTP(
		ctx context.Context,
		env string,
		capIR *contract.CapabilityIR,
		params map[string]any,
		fields []string,
		oboUser *store.AccountRecord,
		dryRun bool,
	) (statusCode int, payload map[string]any, err error)

	InvokeMCP(
		ctx context.Context,
		env string,
		capIR *contract.CapabilityIR,
		params map[string]any,
		fields []string,
		oboUser *store.AccountRecord,
		dryRun bool,
	) (isError bool, payload map[string]any, err error)
}

// AcceptanceCase defines a saved or candidate-level verification assertion executed across HTTP & MCP.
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

// AcceptanceCaseResult summarizes one case's HTTP + MCP verification result.
type AcceptanceCaseResult struct {
	Name       string `json:"name"`
	Passed     bool   `json:"passed"`
	HTTPStatus int    `json:"httpStatus"`
	HTTPOK     bool   `json:"httpOk"`
	MCPOK      bool   `json:"mcpOk"`
	Error      string `json:"error,omitempty"`
}

// AcceptanceReport aggregates all case outcomes for a candidate.
type AcceptanceReport struct {
	ExecutedAt time.Time              `json:"executedAt"`
	Passed     bool                   `json:"passed"`
	Cases      []AcceptanceCaseResult `json:"cases"`
}

func parseAcceptanceCases(rawJSON string) []AcceptanceCase {
	rawJSON = strings.TrimSpace(rawJSON)
	if rawJSON == "" || rawJSON == "[]" || rawJSON == "null" {
		return nil
	}
	var out []AcceptanceCase
	if err := json.Unmarshal([]byte(rawJSON), &out); err != nil {
		return nil
	}
	return out
}

func evaluatePayloadAssertions(c AcceptanceCase, ok bool, payload map[string]any) (bool, string) {
	wantOK := true
	if c.ExpectOK != nil {
		wantOK = *c.ExpectOK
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
		return true, ""
	}
	var rows []any
	if r, ok := payload["data"].([]any); ok {
		rows = r
	} else if dataMap, hasData := payload["data"].(map[string]any); hasData {
		if r, ok := dataMap["rows"].([]any); ok {
			rows = r
		}
	} else if r, ok := payload["rows"].([]any); ok {
		rows = r
	}
	if c.ExpectMinRows > 0 && len(rows) < c.ExpectMinRows {
		return false, fmt.Sprintf("expected at least %d rows, got %d", c.ExpectMinRows, len(rows))
	}
	if len(rows) > 0 && (len(c.ExpectFields) > 0 || len(c.ForbiddenCols) > 0) {
		if first, isMap := rows[0].(map[string]any); isMap {
			for _, f := range c.ExpectFields {
				if _, exists := first[f]; !exists {
					return false, fmt.Sprintf("missing expected field %q", f)
				}
			}
			for _, f := range c.ForbiddenCols {
				if _, exists := first[f]; exists {
					return false, fmt.Sprintf("forbidden field %q leaked in output", f)
				}
			}
		}
	}
	return true, ""
}
