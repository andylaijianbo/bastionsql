package guardrails

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/bastionsql/bastionsql/internal/contract"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
)

var validSQLIdentRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)

// KeysetCursor binds pagination position and version identity via HMAC-SHA256.
type KeysetCursor struct {
	APIID          string `json:"apiId"`
	ReleaseNo      int    `json:"releaseNo"`
	DefinitionHash string `json:"definitionHash"`
	Values         []any  `json:"values"`
	Sig            string `json:"sig"`
}

func EncodeKeysetCursor(hmacKey []byte, c KeysetCursor) (string, error) {
	c.Sig = ""
	sig, err := signCursor(hmacKey, c)
	if err != nil {
		return "", err
	}
	c.Sig = sig
	b, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func DecodeKeysetCursor(hmacKey []byte, rawCursor string, apiID string, releaseNo int, defHash string) (*KeysetCursor, error) {
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(rawCursor))
	if err != nil {
		return nil, berr.New(berr.CodeValidationFailed, "Invalid pagination cursor encoding")
	}
	var c KeysetCursor
	if err := json.Unmarshal(raw, &c); err != nil {
		return nil, berr.New(berr.CodeValidationFailed, "Invalid pagination cursor payload")
	}
	expectedSig, err := signCursor(hmacKey, KeysetCursor{
		APIID:          c.APIID,
		ReleaseNo:      c.ReleaseNo,
		DefinitionHash: c.DefinitionHash,
		Values:         c.Values,
	})
	if err != nil || !hmac.Equal([]byte(c.Sig), []byte(expectedSig)) {
		return nil, berr.New(berr.CodeValidationFailed, "Pagination cursor signature is invalid")
	}
	if c.APIID != apiID || c.ReleaseNo != releaseNo || c.DefinitionHash != defHash {
		return nil, berr.New(berr.CodeValidationFailed, "Pagination cursor does not match active API release")
	}
	return &c, nil
}

func signCursor(hmacKey []byte, c KeysetCursor) (string, error) {
	b, err := json.Marshal(struct {
		APIID          string `json:"apiId"`
		ReleaseNo      int    `json:"releaseNo"`
		DefinitionHash string `json:"definitionHash"`
		Values         []any  `json:"values"`
	}{c.APIID, c.ReleaseNo, c.DefinitionHash, c.Values})
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha256.New, hmacKey)
	_, _ = mac.Write(b)
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}

// ApplyKeysetPagination wraps SQL with deterministic keyset predicate and ORDER BY.
func ApplyKeysetPagination(
	rawSQL string,
	dialect string,
	cfg *contract.PaginationConfig,
	cursor *KeysetCursor,
	requestedLimit int,
	params map[string]any,
) (wrappedSQL string, pageSize int, outParams map[string]any, err error) {
	if cfg == nil || !strings.EqualFold(cfg.Mode, "keyset") || len(cfg.OrderBy) == 0 {
		return rawSQL, requestedLimit, params, nil
	}

	pageSize = requestedLimit
	if pageSize <= 0 {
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

	outParams = make(map[string]any, len(params)+len(cfg.OrderBy))
	for k, v := range params {
		outParams[k] = v
	}

	orderParts := make([]string, 0, len(cfg.OrderBy))
	for _, ob := range cfg.OrderBy {
		if !validSQLIdentRe.MatchString(ob.Column) {
			return "", 0, nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid keyset orderBy column %q", ob.Column))
		}
		dir := "ASC"
		if strings.EqualFold(ob.Direction, "DESC") {
			dir = "DESC"
		}
		orderParts = append(orderParts, fmt.Sprintf(`"%s" %s`, ob.Column, dir))
	}

	whereClause := ""
	if cursor != nil {
		if len(cursor.Values) != len(cfg.OrderBy) {
			return "", 0, nil, berr.New(berr.CodeValidationFailed, "Cursor tuple arity mismatch")
		}
		// Single or lexicographic tuple comparison for uniform ASC/DESC directions
		var conds []string
		for i := 0; i < len(cfg.OrderBy); i++ {
			paramName := fmt.Sprintf("__bastion_ks_%d", i)
			outParams[paramName] = cursor.Values[i]
		}
		if len(cfg.OrderBy) == 1 {
			op := ">"
			if strings.EqualFold(cfg.OrderBy[0].Direction, "DESC") {
				op = "<"
			}
			whereClause = fmt.Sprintf(`WHERE "%s" %s :__bastion_ks_0`, cfg.OrderBy[0].Column, op)
		} else {
			for i := range cfg.OrderBy {
				var eqParts []string
				for j := 0; j < i; j++ {
					eqParts = append(eqParts, fmt.Sprintf(`"%s" = :__bastion_ks_%d`, cfg.OrderBy[j].Column, j))
				}
				op := ">"
				if strings.EqualFold(cfg.OrderBy[i].Direction, "DESC") {
					op = "<"
				}
				cmpPart := fmt.Sprintf(`"%s" %s :__bastion_ks_%d`, cfg.OrderBy[i].Column, op, i)
				if len(eqParts) > 0 {
					conds = append(conds, "("+strings.Join(eqParts, " AND ")+" AND "+cmpPart+")")
				} else {
					conds = append(conds, cmpPart)
				}
			}
			whereClause = "WHERE (" + strings.Join(conds, " OR ") + ")"
		}
	}

	// Note: for MySQL identifier safety use unquoted column names since validSQLIdentRe enforces ^[A-Za-z_][A-Za-z0-9_]*$
	if sqlast.NormalizeDialect(dialect) == "mysql" {
		orderParts = make([]string, 0, len(cfg.OrderBy))
		for _, ob := range cfg.OrderBy {
			dir := "ASC"
			if strings.EqualFold(ob.Direction, "DESC") {
				dir = "DESC"
			}
			orderParts = append(orderParts, fmt.Sprintf("`%s` %s", ob.Column, dir))
		}
		whereClause = strings.ReplaceAll(whereClause, `"`, "`")
	}

	wrappedSQL = fmt.Sprintf(
		"SELECT * FROM (\n%s\n) AS bastion_ks %s ORDER BY %s",
		cleanSQL,
		whereClause,
		strings.Join(orderParts, ", "),
	)
	return wrappedSQL, pageSize, outParams, nil
}

// ExtractNextCursorValues reads the keyset column values from the last returned row.
func ExtractNextCursorValues(lastRow map[string]any, cfg *contract.PaginationConfig) ([]any, bool) {
	if lastRow == nil || cfg == nil || len(cfg.OrderBy) == 0 {
		return nil, false
	}
	vals := make([]any, len(cfg.OrderBy))
	for i, ob := range cfg.OrderBy {
		v, ok := lastRow[ob.Column]
		if !ok {
			return nil, false
		}
		vals[i] = v
	}
	return vals, true
}
