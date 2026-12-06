package guardrails

import (
	"fmt"
	"strings"

	"github.com/bastionsql/bastionsql/internal/contract"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
)

// ApplyFieldGuardrails enforces Denied field stripping, explicit BASTION_FIELD_DENIED
// rejection, requested field projection, and redact/partial/hash masking.
func ApplyFieldGuardrails(
	rows []map[string]any,
	eff contract.EffectiveContract,
	requestedFields []string,
) (outRows []map[string]any, returnedFields []string, omittedFields []string, err error) {
	effectiveMap := make(map[string]contract.FieldDef, len(eff.EffectiveFields))
	effectiveOrder := make([]string, 0, len(eff.EffectiveFields))
	for _, f := range eff.EffectiveFields {
		effectiveMap[f.Name] = f
		effectiveOrder = append(effectiveOrder, f.Name)
	}

	deniedSet := make(map[string]bool, len(eff.DeniedFields))
	for _, name := range eff.DeniedFields {
		deniedSet[name] = true
	}

	var selectedOrder []string
	if len(requestedFields) > 0 {
		seen := make(map[string]bool, len(requestedFields))
		for _, rf := range requestedFields {
			name := strings.TrimSpace(rf)
			if name == "" {
				continue
			}
			if deniedSet[name] {
				return nil, nil, nil, berr.New(
					berr.CodeFieldDenied,
					fmt.Sprintf("Requested field %q is denied by API or binding policy", name),
					map[string]any{"field": name},
				).WithRemediation("omit_denied_field", fmt.Sprintf("Remove %q from requested fields.", name), false)
			}
			if _, ok := effectiveMap[name]; !ok {
				return nil, nil, nil, berr.New(
					berr.CodeFieldDenied,
					fmt.Sprintf("Requested field %q is not in effective contract fields", name),
					map[string]any{"field": name},
				)
			}
			if !seen[name] {
				seen[name] = true
				selectedOrder = append(selectedOrder, name)
			}
		}
	} else {
		selectedOrder = effectiveOrder
	}

	selectedSet := make(map[string]bool, len(selectedOrder))
	for _, name := range selectedOrder {
		selectedSet[name] = true
	}

	outRows = make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		projected := make(map[string]any, len(selectedOrder))
		if len(effectiveMap) == 0 && len(requestedFields) == 0 {
			for k, v := range row {
				if !deniedSet[k] {
					projected[k] = v
				}
			}
		} else {
			for _, name := range selectedOrder {
				fDef := effectiveMap[name]
				val, exists := row[name]
				if !exists {
					continue
				}
				projected[name] = maskFieldValue(val, fDef)
			}
		}
		outRows = append(outRows, projected)
	}

	omittedFields = append([]string(nil), eff.DeniedFields...)
	if len(selectedOrder) > 0 {
		returnedFields = selectedOrder
	} else if len(outRows) > 0 {
		for k := range outRows[0] {
			if selectedSet[k] || len(effectiveMap) == 0 {
				returnedFields = append(returnedFields, k)
			}
		}
	}
	return outRows, returnedFields, omittedFields, nil
}

func maskFieldValue(val any, f contract.FieldDef) any {
	if val == nil {
		return nil
	}
	mode := strings.ToLower(strings.TrimSpace(f.Mask))
	if mode == "" && strings.EqualFold(string(f.Permission), string(contract.FieldMasked)) {
		mode = "redact"
	}
	if mode == "" {
		return val
	}

	s := fmt.Sprint(val)
	switch mode {
	case "redact":
		return "***"
	case "hash":
		return "sha256:" + hash.SHA256Hex([]byte(s))[:12]
	case "partial":
		return partialMask(s)
	default:
		return "***"
	}
}

func partialMask(s string) string {
	if at := strings.IndexByte(s, '@'); at > 0 {
		local := s[:at]
		domain := s[at:]
		return local[:1] + "***" + domain
	}
	runes := []rune(s)
	if len(runes) <= 2 {
		return "***"
	}
	return string(runes[0]) + "***" + string(runes[len(runes)-1])
}
