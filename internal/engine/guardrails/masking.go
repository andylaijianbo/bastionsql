package guardrails

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

type maskKind uint8

const (
	maskNone maskKind = iota
	maskRedact
	maskHash
	maskPartial
	maskEmail
	maskPhone
)

type fieldPlan struct {
	name string
	mask maskKind
}

func ValidateRequestedFields(eff contract.EffectiveContract, requestedFields []string) ([]string, error) {
	selected, _, err := resolveRequestedFields(eff, requestedFields, false)
	return selected, err
}

// FieldSelection is a requested-field list validated against one effective
// contract, so a request resolves it once and applies it to the rows later.
type FieldSelection struct {
	requested bool
	selected  []string
	plans     []fieldPlan
}

// SelectFields validates requestedFields like ValidateRequestedFields and
// keeps the resolved projection for ApplyFieldSelection with the same eff.
func SelectFields(eff contract.EffectiveContract, requestedFields []string) (FieldSelection, error) {
	if len(requestedFields) == 0 {
		return FieldSelection{}, nil
	}
	selected, plans, err := resolveRequestedFields(eff, requestedFields, true)
	if err != nil {
		return FieldSelection{}, err
	}
	return FieldSelection{requested: true, selected: selected, plans: plans}, nil
}

func resolveRequestedFields(eff contract.EffectiveContract, requestedFields []string, withPlans bool) ([]string, []fieldPlan, error) {
	if len(requestedFields) == 0 {
		return nil, nil, nil
	}
	// Fast path for typical small contracts & field requests: zero map allocations.
	if len(eff.EffectiveFields) <= 16 && len(eff.DeniedFields) <= 16 && len(requestedFields) <= 16 {
		selected := make([]string, 0, len(requestedFields))
		var plans []fieldPlan
		if withPlans {
			plans = make([]fieldPlan, 0, len(requestedFields))
		}
		for _, rf := range requestedFields {
			name := strings.TrimSpace(rf)
			if name == "" {
				continue
			}
			for _, denied := range eff.DeniedFields {
				if strings.EqualFold(denied, name) {
					return nil, nil, berr.New(berr.CodeFieldDenied, fmt.Sprintf("Requested field %q is denied by API or binding policy", name), map[string]any{"field": name}).
						WithRemediation("omit_denied_field", fmt.Sprintf("Remove %q from requested fields.", name), false)
				}
			}
			var matched *contract.FieldDef
			for i := range eff.EffectiveFields {
				if strings.EqualFold(eff.EffectiveFields[i].Name, name) {
					matched = &eff.EffectiveFields[i]
					break
				}
			}
			if matched == nil {
				return nil, nil, berr.New(berr.CodeFieldDenied, fmt.Sprintf("Requested field %q is not in effective contract fields", name), map[string]any{"field": name})
			}
			dup := false
			for _, s := range selected {
				if s == matched.Name {
					dup = true
					break
				}
			}
			if !dup {
				selected = append(selected, matched.Name)
				if withPlans {
					plans = append(plans, fieldPlan{name: matched.Name, mask: resolveMaskKind(*matched)})
				}
			}
		}
		return selected, plans, nil
	}
	deniedLower := make(map[string]bool, len(eff.DeniedFields))
	for _, n := range eff.DeniedFields {
		deniedLower[strings.ToLower(n)] = true
	}
	effByLower := make(map[string]contract.FieldDef, len(eff.EffectiveFields))
	for _, f := range eff.EffectiveFields {
		effByLower[strings.ToLower(f.Name)] = f
	}
	seen, selected := make(map[string]bool, len(requestedFields)), make([]string, 0, len(requestedFields))
	var plans []fieldPlan
	if withPlans {
		plans = make([]fieldPlan, 0, len(requestedFields))
	}
	for _, rf := range requestedFields {
		name := strings.TrimSpace(rf)
		if name == "" {
			continue
		}
		lower := strings.ToLower(name)
		if deniedLower[lower] {
			return nil, nil, berr.New(berr.CodeFieldDenied, fmt.Sprintf("Requested field %q is denied by API or binding policy", name), map[string]any{"field": name}).
				WithRemediation("omit_denied_field", fmt.Sprintf("Remove %q from requested fields.", name), false)
		}
		fdef, ok := effByLower[lower]
		if !ok {
			return nil, nil, berr.New(berr.CodeFieldDenied, fmt.Sprintf("Requested field %q is not in effective contract fields", name), map[string]any{"field": name})
		}
		if !seen[fdef.Name] {
			seen[fdef.Name], selected = true, append(selected, fdef.Name)
			if withPlans {
				plans = append(plans, fieldPlan{name: fdef.Name, mask: resolveMaskKind(fdef)})
			}
		}
	}
	return selected, plans, nil
}

func ApplyFieldGuardrails(rows []map[string]any, eff contract.EffectiveContract, requestedFields []string) (outRows []map[string]any, returnedFields []string, omittedFields []string, err error) {
	sel, err := SelectFields(eff, requestedFields)
	if err != nil {
		return nil, nil, nil, err
	}
	return ApplyFieldSelection(rows, eff, sel)
}

// ApplyFieldSelection is ApplyFieldGuardrails with the requested fields
// already resolved by SelectFields against eff. When the projection would
// copy every row unchanged (all effective fields unmasked and each row holding
// exactly those columns) the input rows are returned as they are; callers
// treat result rows as read-only.
func ApplyFieldSelection(rows []map[string]any, eff contract.EffectiveContract, sel FieldSelection) (outRows []map[string]any, returnedFields []string, omittedFields []string, err error) {
	if len(eff.DeniedFields) > 0 {
		omittedFields = append([]string(nil), eff.DeniedFields...)
	}
	var plans []fieldPlan
	var selectedOrder []string
	if !sel.requested {
		if len(eff.EffectiveFields) == 0 {
			if eff.ExplicitFields {
				outRows = make([]map[string]any, len(rows))
				for i := range rows {
					outRows[i] = map[string]any{}
				}
				return outRows, []string{}, omittedFields, nil
			}
			if len(eff.DeniedFields) == 0 {
				outRows = append([]map[string]any(nil), rows...)
			} else {
				deniedLower := make(map[string]bool, len(eff.DeniedFields))
				for _, n := range eff.DeniedFields {
					deniedLower[strings.ToLower(n)] = true
				}
				outRows = make([]map[string]any, len(rows))
				for i, row := range rows {
					p := make(map[string]any, len(row))
					for k, v := range row {
						if !deniedLower[strings.ToLower(k)] {
							p[k] = v
						}
					}
					outRows[i] = p
				}
			}
			if len(outRows) > 0 {
				returnedFields = make([]string, 0, len(outRows[0]))
				for k := range outRows[0] {
					returnedFields = append(returnedFields, k)
				}
			}
			return outRows, returnedFields, omittedFields, nil
		}
		if rowsMatchUnmaskedFields(rows, eff.EffectiveFields) {
			selectedOrder = make([]string, len(eff.EffectiveFields))
			for i, f := range eff.EffectiveFields {
				selectedOrder[i] = f.Name
			}
			return rows, selectedOrder, omittedFields, nil
		}
		plans, selectedOrder = make([]fieldPlan, len(eff.EffectiveFields)), make([]string, len(eff.EffectiveFields))
		for i, f := range eff.EffectiveFields {
			plans[i], selectedOrder[i] = fieldPlan{name: f.Name, mask: resolveMaskKind(f)}, f.Name
		}
	} else {
		selectedOrder, plans = sel.selected, sel.plans
	}
	outRows = make([]map[string]any, len(rows))
	for i, row := range rows {
		projected := make(map[string]any, len(plans))
		for _, p := range plans {
			if val, ok := row[p.name]; ok {
				projected[p.name] = applyMaskPlan(val, p.mask)
			}
		}
		outRows[i] = projected
	}
	return outRows, selectedOrder, omittedFields, nil
}

// rowsMatchUnmaskedFields reports whether projecting rows onto fields would
// reproduce every row unchanged: no field is masked and each row has exactly
// the fields' columns.
func rowsMatchUnmaskedFields(rows []map[string]any, fields []contract.FieldDef) bool {
	for _, f := range fields {
		if resolveMaskKind(f) != maskNone {
			return false
		}
	}
	for _, row := range rows {
		if len(row) != len(fields) {
			return false
		}
		for _, f := range fields {
			if _, ok := row[f.Name]; !ok {
				return false
			}
		}
	}
	return true
}

func resolveMaskKind(f contract.FieldDef) maskKind {
	mode := strings.ToLower(strings.TrimSpace(f.Mask))
	if mode == "" && strings.EqualFold(string(f.Permission), string(contract.FieldMasked)) {
		mode = "redact"
	}
	switch mode {
	case "":
		return maskNone
	case "hash":
		return maskHash
	case "partial":
		return maskPartial
	case "email":
		return maskEmail
	case "phone":
		return maskPhone
	default:
		return maskRedact
	}
}

// PreviewFieldMask applies the runtime mask to a synthetic value for catalog documentation.
func PreviewFieldMask(f contract.FieldDef) (string, string) {
	kind := resolveMaskKind(f)
	var name, sample string
	switch kind {
	case maskHash:
		name, sample = "hash", "sample"
	case maskPartial:
		name, sample = "partial", "Sample"
	case maskEmail:
		name, sample = "email", "reader@example.org"
	case maskPhone:
		name, sample = "phone", "+1 202 555 0148"
	case maskRedact:
		name, sample = "redact", "sample"
	default:
		return "", ""
	}
	return name, fmt.Sprint(applyMaskPlan(sample, kind))
}

func applyMaskPlan(val any, kind maskKind) any {
	if kind == maskNone || val == nil {
		return val
	}
	if kind == maskRedact {
		return "***"
	}
	var s string
	switch v := val.(type) {
	case string:
		s = v
	case []byte:
		s = string(v)
	default:
		s = fmt.Sprint(val)
	}
	switch kind {
	case maskHash:
		sum := sha256.Sum256([]byte(s))
		var out [19]byte
		copy(out[:], "sha256:")
		hex.Encode(out[7:], sum[:6])
		return string(out[:])
	case maskEmail:
		if at := strings.IndexByte(s, '@'); at > 0 {
			if r, n := utf8.DecodeRuneInString(s[:at]); n > 0 && r != utf8.RuneError {
				return string(r) + "***" + s[at:]
			}
		}
	case maskPhone:
		if runes := []rune(s); len(runes) > 4 {
			return "***" + string(runes[len(runes)-4:])
		}
	case maskPartial:
		if at := strings.IndexByte(s, '@'); at > 0 {
			if r, n := utf8.DecodeRuneInString(s[:at]); n > 0 && r != utf8.RuneError {
				return string(r) + "***" + s[at:]
			}
			return "***" + s[at:]
		}
		if runes := []rune(s); len(runes) > 2 {
			return string(runes[0]) + "***" + string(runes[len(runes)-1])
		}
	}
	return "***"
}
