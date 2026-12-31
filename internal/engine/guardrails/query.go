package guardrails

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
)

var sqlFilterOpMap = map[string]string{
	"eq": "=", "ne": "<>", "gt": ">", "gte": ">=", "lt": "<", "lte": "<=", "like": "LIKE",
}

// ApplyDeclaredQuery applies the contract's whitelisted filters and sort keys
// to a read-only query. Caller values are always bound as parameters; the
// request can only select a declared column, operator and direction.
func ApplyDeclaredQuery(rawSQL, dialect string, cfg *contract.QueryConfig, request map[string]any, bound map[string]any) (string, map[string]any, error) {
	if cfg == nil || (len(cfg.Filters) == 0 && cfg.Sort == nil) {
		return rawSQL, bound, nil
	}
	outParams := make(map[string]any, len(bound)+len(cfg.Filters))
	for k, v := range bound {
		outParams[k] = v
	}
	var preds []string
	for i := range cfg.Filters {
		got, err := buildFilterPredicates(cfg.Filters[i], i, request, dialect, outParams)
		if err != nil {
			return "", nil, err
		}
		preds = append(preds, got...)
	}
	orderBy, err := buildOrderBy(cfg.Sort, request, dialect)
	if err != nil {
		return "", nil, err
	}
	if len(preds) == 0 && orderBy == "" {
		return rawSQL, bound, nil
	}
	cleanSQL, err := sqlast.StripTrailingSemicolon(rawSQL, dialect)
	if err != nil {
		return "", nil, berr.New(berr.CodeSQLRejected, "Query filters and sorting require a single read-only SQL statement")
	}
	var tail strings.Builder
	if len(preds) > 0 {
		tail.WriteString(" WHERE ")
		tail.WriteString(strings.Join(preds, " AND "))
	}
	if orderBy != "" {
		tail.WriteString(" ORDER BY ")
		tail.WriteString(orderBy)
	}
	wrapped, err := sqlast.WrapDerivedTable(cleanSQL, dialect, sqlast.DerivedTableAlias(dialect, "bastion_query"), tail.String(), orderBy != "")
	if err != nil {
		return "", nil, berr.Internal(berr.CodeSQLRejected, "Query filters and sorting cannot wrap this SQL statement", err)
	}
	return wrapped, outParams, nil
}

func buildFilterPredicates(f contract.FilterField, idx int, request map[string]any, dialect string, outParams map[string]any) ([]string, error) {
	allowed := make(map[string]bool, len(f.Operators))
	for _, op := range f.Operators {
		allowed[op] = true
	}
	col, err := sqlast.QuoteIdentifier(dialect, f.Column)
	if err != nil {
		return nil, err
	}
	var out []string
	// Suffix form: status=paid, amount_gte=100, amount_lt=500, closed_notnull=1.
	for _, op := range f.Operators {
		if op == "eq" {
			continue
		}
		raw, ok := request[f.Name+"_"+op]
		if !ok || raw == nil {
			continue
		}
		if op == "isnull" || op == "notnull" {
			enabled, err := nullCheckEnabled(raw)
			if err != nil {
				return nil, filterErr(f.Name+"_"+op, err.Error())
			}
			if enabled {
				out = append(out, col+" "+sqlNullCheck(op))
			}
			continue
		}
		values, err := splitValues(raw, op)
		if err != nil {
			return nil, filterErr(f.Name+"_"+op, err.Error())
		}
		pred, err := buildOperatorPredicate(f, idx, op, values, col, outParams)
		if err != nil {
			return nil, err
		}
		out = append(out, pred)
	}
	if raw, ok := request[f.Name]; ok && raw != nil {
		op, values, err := splitFilterRequest(raw, allowed)
		if err != nil {
			return nil, filterErr(f.Name, err.Error())
		}
		pred, err := buildOperatorPredicate(f, idx, op, values, col, outParams)
		if err != nil {
			return nil, err
		}
		out = append(out, pred)
	}
	return out, nil
}

func buildOperatorPredicate(f contract.FilterField, idx int, op string, values []string, col string, outParams map[string]any) (string, error) {
	allowed := make(map[string]bool, len(f.Operators))
	for _, candidate := range f.Operators {
		allowed[candidate] = true
	}
	if !allowed[op] {
		return "", filterErr(f.Name, fmt.Sprintf("operator %q is not allowed for this filter", op))
	}
	switch op {
	case "isnull":
		return col + " IS NULL", nil
	case "notnull":
		return col + " IS NOT NULL", nil
	case "in":
		if len(values) == 0 {
			return "", filterErr(f.Name, "in filter requires at least one value")
		}
		if len(values) > f.MaxValues {
			return "", filterErr(f.Name, fmt.Sprintf("in filter accepts at most %d values", f.MaxValues))
		}
		marks := make([]string, len(values))
		for j, v := range values {
			name := fmt.Sprintf("__bastion_qf_%d_%s_%d", idx, op, j)
			coerced, err := bindFilterValue(f, name, v, outParams)
			if err != nil {
				return "", err
			}
			outParams[name] = coerced
			marks[j] = ":" + name
		}
		return fmt.Sprintf("%s IN (%s)", col, strings.Join(marks, ", ")), nil
	case "between":
		if len(values) != 2 || values[0] == "" || values[1] == "" {
			return "", filterErr(f.Name, "between filter requires exactly two values, for example between:10,20")
		}
		loName := fmt.Sprintf("__bastion_qf_%d_%s_lo", idx, op)
		hiName := fmt.Sprintf("__bastion_qf_%d_%s_hi", idx, op)
		lo, err := bindFilterValue(f, loName, values[0], outParams)
		if err != nil {
			return "", err
		}
		hi, err := bindFilterValue(f, hiName, values[1], outParams)
		if err != nil {
			return "", err
		}
		outParams[loName], outParams[hiName] = lo, hi
		return fmt.Sprintf("%s BETWEEN :%s AND :%s", col, loName, hiName), nil
	default:
		if len(values) != 1 || values[0] == "" {
			return "", filterErr(f.Name, fmt.Sprintf("operator %q requires exactly one non-empty value", op))
		}
		operand := values[0]
		if op == "like" && len(operand) > 256 {
			return "", filterErr(f.Name, "like operand exceeds 256 characters")
		}
		name := fmt.Sprintf("__bastion_qf_%d_%s", idx, op)
		coerced, err := bindFilterValue(f, name, operand, outParams)
		if err != nil {
			return "", err
		}
		outParams[name] = coerced
		sqlOp := sqlFilterOpMap[op]
		return fmt.Sprintf("%s %s :%s", col, sqlOp, name), nil
	}
}

func bindFilterValue(f contract.FilterField, name, raw string, outParams map[string]any) (any, error) {
	if _, exists := outParams[name]; exists {
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Query filter placeholder %q conflicts with a bound parameter", name))
	}
	return coerceFilterValue(f, raw)
}

// nullCheckEnabled treats ?col_isnull=false / =0 as "do not apply this filter"
// instead of silently turning a false flag into IS NULL.
func nullCheckEnabled(raw any) (bool, error) {
	switch v := raw.(type) {
	case bool:
		return v, nil
	case string:
		switch strings.ToLower(strings.TrimSpace(v)) {
		case "true", "1":
			return true, nil
		case "false", "0":
			return false, nil
		}
	case float64:
		return v != 0, nil
	case int:
		return v != 0, nil
	case int64:
		return v != 0, nil
	case json.Number:
		return v.String() != "0", nil
	}
	return true, nil
}

func sqlNullCheck(op string) string {
	if op == "isnull" {
		return "IS NULL"
	}
	return "IS NOT NULL"
}

// splitValues splits an IN or BETWEEN operand, accepting either a list or a
// comma-separated string.
func splitValues(raw any, op string) ([]string, error) {
	if list, ok := rawList(raw); ok {
		values := make([]string, 0, len(list))
		for _, item := range list {
			s, ok := scalarString(item)
			if !ok {
				return nil, fmt.Errorf("filter values must be scalars")
			}
			values = append(values, s)
		}
		return values, nil
	}
	s, ok := scalarString(raw)
	if !ok {
		return nil, fmt.Errorf("filter value must be a scalar")
	}
	if op != "in" && op != "between" {
		return []string{s}, nil
	}
	parts := text.SplitCSV(s)
	if op == "between" && len(parts) != 2 {
		return nil, fmt.Errorf("between requires exactly two comma-separated values")
	}
	values := make([]string, 0, len(parts))
	for _, p := range parts {
		if p = strings.TrimSpace(p); p != "" {
			values = append(values, p)
		}
	}
	return values, nil
}

// splitFilterRequest accepts either "op:value" or a bare value, and turns a
// repeated/array request value into an IN list. It returns the operator and
// the raw operand strings.
func splitFilterRequest(raw any, allowed map[string]bool) (string, []string, error) {
	if list, ok := rawList(raw); ok {
		if !allowed["in"] {
			return "", nil, fmt.Errorf("this filter does not accept multiple values")
		}
		values := make([]string, 0, len(list))
		for _, item := range list {
			s, ok := scalarString(item)
			if !ok {
				return "", nil, fmt.Errorf("filter values must be scalars")
			}
			values = append(values, s)
		}
		return "in", values, nil
	}
	s, ok := scalarString(raw)
	if !ok {
		return "", nil, fmt.Errorf("filter value must be a scalar")
	}
	op := ""
	operand := s
	if bare := strings.ToLower(strings.TrimSpace(s)); (bare == "isnull" || bare == "notnull") && allowed[bare] {
		return bare, nil, nil
	}
	if i := strings.IndexByte(s, ':'); i > 0 {
		prefix := strings.ToLower(s[:i])
		if queryOperatorSet[prefix] {
			op, operand = prefix, s[i+1:]
		}
	}
	if op == "" {
		if allowed["eq"] {
			op = "eq"
		} else {
			for _, candidate := range []string{"like", "gte", "lte", "gt", "lt", "ne"} {
				if allowed[candidate] {
					op = candidate
					break
				}
			}
			if op == "" {
				return "", nil, fmt.Errorf("this filter requires an operator prefix")
			}
		}
	}
	if op == "in" || op == "between" {
		parts := text.SplitCSV(operand)
		values := make([]string, 0, len(parts))
		for _, p := range parts {
			p = strings.TrimSpace(p)
			if p == "" {
				continue
			}
			values = append(values, p)
		}
		return op, values, nil
	}
	return op, []string{operand}, nil
}

var queryOperatorSet = map[string]bool{
	"eq": true, "ne": true, "gt": true, "gte": true, "lt": true, "lte": true,
	"in": true, "like": true, "between": true, "isnull": true, "notnull": true,
}

func coerceFilterValue(f contract.FilterField, raw string) (any, error) {
	def := params.ParamDef{Name: f.Name, Type: f.Type, Enum: f.Enum}
	v, err := params.CoerceValue(def, raw)
	if err != nil {
		return nil, err
	}
	return v, nil
}

func buildOrderBy(cfg *contract.SortConfig, request map[string]any, dialect string) (string, error) {
	if cfg == nil {
		return "", nil
	}
	spec := strings.TrimSpace(cfg.Default)
	if raw, ok := request[cfg.Param]; ok && raw != nil {
		if s, ok := scalarString(raw); ok && strings.TrimSpace(s) != "" {
			spec = strings.TrimSpace(s)
		}
	}
	if spec == "" {
		return "", nil
	}
	parts := text.SplitCSV(spec)
	if len(parts) > cfg.MaxKeys {
		return "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("sort accepts at most %d keys", cfg.MaxKeys))
	}
	seen := make(map[string]bool, len(parts))
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		key := strings.TrimSpace(part)
		dir := "ASC"
		if strings.HasPrefix(key, "-") {
			dir, key = "DESC", strings.TrimSpace(key[1:])
		} else if strings.HasPrefix(key, "+") {
			key = strings.TrimSpace(key[1:])
		}
		col, ok := cfg.Columns[key]
		if !ok || key == "" {
			return "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("Sort key %q is not allowed", key))
		}
		low := strings.ToLower(key)
		if seen[low] {
			return "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("Sort key %q is repeated", key))
		}
		seen[low] = true
		quoted, err := sqlast.QuoteIdentifier(dialect, col)
		if err != nil {
			return "", err
		}
		out = append(out, quoted+" "+dir)
	}
	return strings.Join(out, ", "), nil
}

func rawList(v any) ([]any, bool) {
	switch list := v.(type) {
	case []any:
		return list, true
	case []string:
		out := make([]any, len(list))
		for i, s := range list {
			out[i] = s
		}
		return out, true
	}
	return nil, false
}

func scalarString(v any) (string, bool) {
	switch s := v.(type) {
	case string:
		return s, true
	case fmt.Stringer:
		return s.String(), true
	case int:
		return fmt.Sprintf("%d", s), true
	case int64:
		return fmt.Sprintf("%d", s), true
	case float64:
		return strconv.FormatFloat(s, 'f', -1, 64), true
	case bool:
		return fmt.Sprintf("%t", s), true
	}
	return "", false
}

func filterErr(name, msg string) error {
	return berr.New(berr.CodeValidationFailed, fmt.Sprintf("Query filter %q: %s", name, msg), map[string]any{"field": name})
}
