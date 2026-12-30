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
	for i, ob := range effOrderBy {
		if !validSQLIdentRe.MatchString(ob.Column) {
			return "", 0, nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid keyset orderBy column %q", ob.Column))
		}
		q, err := sqlast.QuoteIdentifier(dialect, ob.Column)
		if err != nil {
			return "", 0, nil, err
		}
		dir := "ASC"
		if strings.EqualFold(ob.Direction, "DESC") {
			dir = "DESC"
		}
		quotedCols[i], orderParts[i] = q, q+" "+dir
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
		conds := make([]string, len(effOrderBy))
		for i := range effOrderBy {
			if cursor.Values[i] == nil {
				return "", 0, nil, berr.New(berr.CodeValidationFailed, "Keyset cursor values must not be null")
			}
			outParams[fmt.Sprintf("__bastion_ks_%d", i)] = cursor.Values[i]
			op := ">"
			if strings.EqualFold(effOrderBy[i].Direction, "DESC") {
				op = "<"
			}
			cmp := fmt.Sprintf("%s %s :__bastion_ks_%d", quotedCols[i], op, i)
			if i == 0 {
				conds[i] = cmp
				continue
			}
			eqs := make([]string, i)
			for j := 0; j < i; j++ {
				eqs[j] = fmt.Sprintf("%s = :__bastion_ks_%d", quotedCols[j], j)
			}
			conds[i] = "(" + strings.Join(eqs, " AND ") + " AND " + cmp + ")"
		}
		if len(conds) == 1 {
			whereClause = "WHERE " + conds[0]
		} else {
			whereClause = "WHERE (" + strings.Join(conds, " OR ") + ")"
		}
	}
	return fmt.Sprintf("SELECT * FROM (\n%s\n) %s %s ORDER BY %s", cleanSQL, sqlast.DerivedTableAlias(dialect, "bastion_ks"), whereClause, strings.Join(orderParts, ", ")), pageSize, outParams, nil
}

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
		if !ok || v == nil {
			return nil, false
		}
		vals[i] = v
	}
	return vals, true
}
