package guardrails

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
)

var validSQLIdentRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)

type KeysetCursor struct {
	APIID          string `json:"apiId"`
	Environment    string `json:"env,omitempty"`
	ReleaseNo      int    `json:"releaseNo"`
	DefinitionHash string `json:"definitionHash"`
	Values         []any  `json:"values"`
	Sig            string `json:"-"`
}

type cursorWire struct {
	APIID          string            `json:"apiId"`
	Environment    string            `json:"env,omitempty"`
	ReleaseNo      int               `json:"releaseNo"`
	DefinitionHash string            `json:"definitionHash"`
	Values         []json.RawMessage `json:"values"`
}

func EncodeKeysetCursor(hmacKey []byte, c KeysetCursor) (string, error) {
	payload, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	p64 := base64.RawURLEncoding.EncodeToString(payload)
	return p64 + "." + signCursorBytes(hmacKey, p64), nil
}

func DecodeKeysetCursor(hmacKey []byte, rawCursor, apiID string, releaseNo int, defHash string) (*KeysetCursor, error) {
	trimmed := strings.TrimSpace(rawCursor)
	dot := strings.IndexByte(trimmed, '.')
	if dot <= 0 || dot+1 >= len(trimmed) {
		return nil, berr.New(berr.CodeValidationFailed, "Invalid pagination cursor encoding")
	}
	p64, sig64 := trimmed[:dot], trimmed[dot+1:]
	if !hmac.Equal([]byte(sig64), []byte(signCursorBytes(hmacKey, p64))) {
		return nil, berr.New(berr.CodeValidationFailed, "Pagination cursor signature is invalid")
	}
	raw, err := base64.RawURLEncoding.DecodeString(p64)
	if err != nil {
		return nil, berr.New(berr.CodeValidationFailed, "Invalid pagination cursor encoding")
	}
	var w cursorWire
	if json.Unmarshal(raw, &w) != nil {
		return nil, berr.New(berr.CodeValidationFailed, "Invalid pagination cursor payload")
	}
	vals := make([]any, len(w.Values))
	for i, rv := range w.Values {
		if len(rv) > 0 && ((rv[0] >= '0' && rv[0] <= '9') || rv[0] == '-') {
			if iv, err := strconv.ParseInt(string(rv), 10, 64); err == nil {
				vals[i] = iv
				continue
			}
		}
		var v any
		if json.Unmarshal(rv, &v) != nil {
			return nil, berr.New(berr.CodeValidationFailed, "Invalid pagination cursor payload")
		}
		if f, ok := v.(float64); ok && f == math.Trunc(f) && f >= -9223372036854775808.0 && f < 9223372036854775808.0 {
			v = int64(f)
		}
		vals[i] = v
	}
	if w.APIID != apiID || w.ReleaseNo != releaseNo || w.DefinitionHash != defHash {
		return nil, berr.New(berr.CodeValidationFailed, "Pagination cursor does not match active API release")
	}
	return &KeysetCursor{APIID: w.APIID, Environment: w.Environment, ReleaseNo: w.ReleaseNo, DefinitionHash: w.DefinitionHash, Values: vals, Sig: sig64}, nil
}

func signCursorBytes(hmacKey []byte, payloadB64 string) string {
	mac := hmac.New(sha256.New, hmacKey)
	_, _ = mac.Write([]byte(payloadB64))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// EffectiveKeysetOrderBy returns cfg.OrderBy extended with the KeyColumns
// tie-breakers (ASC) that are not already present in OrderBy.
func EffectiveKeysetOrderBy(cfg *contract.PaginationConfig) []contract.OrderBySpec {
	if cfg == nil {
		return nil
	}
	out := make([]contract.OrderBySpec, 0, len(cfg.OrderBy)+len(cfg.KeyColumns))
	seen := make(map[string]bool, cap(out))
	for _, ob := range cfg.OrderBy {
		out = append(out, ob)
		seen[strings.ToLower(strings.TrimSpace(ob.Column))] = true
	}
	for _, raw := range cfg.KeyColumns {
		col := strings.TrimSpace(raw)
		if col == "" || seen[strings.ToLower(col)] {
			continue
		}
		seen[strings.ToLower(col)] = true
		out = append(out, contract.OrderBySpec{Column: col, Direction: "ASC"})
	}
	return out
}

func ApplyKeysetPagination(rawSQL, dialect string, cfg *contract.PaginationConfig, cursor *KeysetCursor, requestedLimit int, params map[string]any) (wrappedSQL string, pageSize int, outParams map[string]any, err error) {
	if cfg == nil || !strings.EqualFold(cfg.Mode, "keyset") || len(cfg.OrderBy) == 0 {
		return rawSQL, requestedLimit, params, nil
	}
	effOrderBy := EffectiveKeysetOrderBy(cfg)
	if pageSize = requestedLimit; pageSize <= 0 {
		pageSize = cfg.DefaultPageSize
	}
	if pageSize <= 0 {
		pageSize = 20
	}
	if cfg.MaxPageSize > 0 && pageSize > cfg.MaxPageSize {
		pageSize = cfg.MaxPageSize
	}
	cleanSQL, err := sqlast.StripTrailingSemicolon(rawSQL, dialect)
	if err != nil {
		return "", 0, nil, berr.New(berr.CodeSQLRejected, err.Error())
	}
	quotedCols, orderParts := make([]string, len(effOrderBy)), make([]string, len(effOrderBy))
	nullsLarge, explicitNulls := keysetNullOrder(dialect)
	desc := make([]bool, len(effOrderBy))
	for i, ob := range effOrderBy {
		if !validSQLIdentRe.MatchString(ob.Column) {
			return "", 0, nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid keyset orderBy column %q", ob.Column))
		}
		q, err := sqlast.QuoteIdentifier(dialect, ob.Column)
		if err != nil {
			return "", 0, nil, err
		}
		desc[i] = strings.EqualFold(ob.Direction, "DESC")
		dir := "ASC"
		if desc[i] {
			dir = "DESC"
		}
		quotedCols[i], orderParts[i] = q, q+" "+dir
		if explicitNulls {
			if nullsLarge != desc[i] {
				orderParts[i] += " NULLS LAST"
			} else {
				orderParts[i] += " NULLS FIRST"
			}
		}
	}
	outParams = make(map[string]any, len(params)+len(effOrderBy))
	for k, v := range params {
		outParams[k] = v
	}
	whereClause := ""
	if cursor != nil {
		if len(cursor.Values) != len(effOrderBy) {
			return "", 0, nil, berr.New(berr.CodeValidationFailed, "Cursor tuple arity mismatch")
		}
		sqlite := sqlast.NormalizeDialect(dialect) == "sqlite"
		eqs := make([]string, 0, len(effOrderBy))
		var conds []string
		for i, v := range cursor.Values {
			q := quotedCols[i]
			// NULL sorts after every value in this column's order when the
			// dialect treats NULL as largest and the column is ascending, or
			// as smallest and the column is descending.
			nullsAfter := nullsLarge != desc[i]
			var after, eq string
			if v == nil {
				eq = q + " IS NULL"
				if !nullsAfter {
					after = q + " IS NOT NULL"
				}
			} else {
				param := fmt.Sprintf(":__bastion_ks_%d", i)
				outParams[param[1:]] = v
				col := q
				if sqlite && isNormalizedTimestamp(v) {
					// SQLite stores DATETIME as text ("2026-01-01 08:00:00")
					// while the driver reports it as time.Time, which the
					// cursor carries as RFC 3339 ("2026-01-01T08:00:00Z").
					// Compare both as instants instead of as text.
					col, param = "julianday("+q+")", "julianday("+param+")"
				}
				op := ">"
				if desc[i] {
					op = "<"
				}
				eq = col + " = " + param
				after = col + " " + op + " " + param
				if nullsAfter {
					after = "(" + after + " OR " + q + " IS NULL)"
				}
			}
			if after != "" {
				if len(eqs) == 0 {
					conds = append(conds, after)
				} else {
					conds = append(conds, "("+strings.Join(eqs, " AND ")+" AND "+after+")")
				}
			}
			eqs = append(eqs, eq)
		}
		switch len(conds) {
		case 0:
			// The cursor sits on the last possible tuple: nothing follows it.
			whereClause = "WHERE 1 = 0"
		case 1:
			whereClause = "WHERE " + conds[0]
		default:
			whereClause = "WHERE (" + strings.Join(conds, " OR ") + ")"
		}
	}
	wrapped, err := sqlast.WrapDerivedTable(cleanSQL, dialect, sqlast.DerivedTableAlias(dialect, "bastion_ks"), " "+whereClause+" ORDER BY "+strings.Join(orderParts, ", "), true)
	if err != nil {
		return "", 0, nil, berr.Internal(berr.CodeSQLRejected, "Keyset pagination cannot wrap this SQL statement", err)
	}
	return wrapped, pageSize, outParams, nil
}

// keysetNullOrder reports whether the dialect's keyset ORDER BY sorts NULL as
// the largest value, and whether it spells that out with NULLS FIRST/LAST.
// PostgreSQL and Oracle already sort NULL largest and spell it out safely;
// Trino also accepts the explicit clause. ClickHouse defaults to the same
// order (NULL largest) but its AST parser rejects NULLS FIRST/LAST syntax, so
// it relies on the default. MySQL, SQLite and SQL Server sort NULL smallest
// and the first and last have no NULLS clause.
func keysetNullOrder(dialect string) (nullsLarge, explicit bool) {
	switch sqlast.NormalizeDialect(dialect) {
	case "postgresql", "oracle", "trino":
		return true, true
	case "clickhouse":
		return true, false
	}
	return false, false
}

// isNormalizedTimestamp reports whether v is a time value as the datasource
// layer renders it into rows (UTC, RFC 3339 with nanoseconds).
func isNormalizedTimestamp(v any) bool {
	s, ok := v.(string)
	if !ok || !strings.HasSuffix(s, "Z") {
		return false
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	return err == nil && t.UTC().Format(time.RFC3339Nano) == s
}

// ExtractNextCursorValues reads the keyset sort values of the last returned
// row. A NULL sort value is a valid position; a missing column is not.
func ExtractNextCursorValues(lastRow map[string]any, cfg *contract.PaginationConfig) ([]any, bool) {
	effOrderBy := EffectiveKeysetOrderBy(cfg)
	if lastRow == nil || len(effOrderBy) == 0 {
		return nil, false
	}
	vals := make([]any, len(effOrderBy))
	for i, ob := range effOrderBy {
		v, ok := lastRow[ob.Column]
		if !ok {
			for k, rv := range lastRow {
				if strings.EqualFold(k, ob.Column) {
					v, ok = rv, true
					break
				}
			}
		}
		if !ok {
			return nil, false
		}
		vals[i] = v
	}
	return vals, true
}
