package guardrails

import (
	"context"
	"fmt"
	"strings"

	"github.com/bastionsql/bastionsql/internal/contract"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
	"github.com/bastionsql/bastionsql/internal/store"
)

// OBOIdentity holds the verified end-user identity attributes injected into SQL row filters.
type OBOIdentity struct {
	AccountID  string
	Department string
	Region     string
}

// RejectSpoofedActorParams fails closed if caller attempts to pass internal __actor_* or __bastion_obo_* keys.
func RejectSpoofedActorParams(params map[string]any) error {
	for k := range params {
		if strings.HasPrefix(k, "__actor_") || strings.HasPrefix(k, "__bastion_obo_") || strings.HasPrefix(k, "__bastion_ks_") {
			return berr.New(
				berr.CodeForbidden,
				fmt.Sprintf("Reserved internal identity/system parameter %q cannot be supplied by caller", k),
			)
		}
	}
	return nil
}

// ResolveOBO verifies X-Delegated-User-Token (bsql_a_*) against st and enforces oboRequired.
func ResolveOBO(ctx context.Context, st store.Store, cfg *contract.AgenticConfig, delegatedToken string) (*OBOIdentity, error) {
	if cfg == nil || !cfg.OBOEnabled {
		return nil, nil
	}
	tok := strings.TrimSpace(delegatedToken)
	if tok == "" {
		if cfg.OBORequired {
			return nil, berr.New(
				berr.CodeOBORequired,
				"This API requires an X-Delegated-User-Token identifying the end user for row-level isolation",
			).WithRemediation("provide_obo_token", "Supply a valid end-user bsql_a_* token in the X-Delegated-User-Token header.", false)
		}
		return nil, nil
	}
	if !strings.HasPrefix(tok, "bsql_a_") {
		return nil, berr.New(berr.CodeOBORequired, "Invalid X-Delegated-User-Token prefix; expected bsql_a_*")
	}

	tokenHash := hash.SHA256Hex([]byte(tok))
	acc, err := st.AuthenticateAuthorByTokenHash(ctx, tokenHash)
	if err != nil {
		return nil, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Verify delegated user token: %v", err))
	}
	if acc == nil {
		return nil, berr.New(berr.CodeOBORequired, "Delegated user token is invalid, expired, or revoked")
	}
	return &OBOIdentity{
		AccountID:  acc.ID,
		Department: acc.Department,
		Region:     acc.Region,
	}, nil
}

// ApplyOBORowScope wraps a read-only SQL query with parameterized department/region predicates.
func ApplyOBORowScope(
	rawSQL string,
	dialect string,
	cfg *contract.AgenticConfig,
	obo *OBOIdentity,
	params map[string]any,
) (string, map[string]any, error) {
	if cfg == nil || !cfg.OBOEnabled || cfg.RowScope == nil || obo == nil {
		return rawSQL, params, nil
	}

	cleanSQL, err := sqlast.StripTrailingSemicolon(rawSQL, dialect)
	if err != nil {
		return "", nil, berr.New(berr.CodeSQLRejected, err.Error())
	}

	outParams := make(map[string]any, len(params)+2)
	for k, v := range params {
		outParams[k] = v
	}

	quoteIdent := func(col string) string {
		if sqlast.NormalizeDialect(dialect) == "mysql" {
			return "`" + col + "`"
		}
		return `"` + col + `"`
	}

	var preds []string
	if deptCol := strings.TrimSpace(cfg.RowScope.DepartmentColumn); deptCol != "" {
		if !validSQLIdentRe.MatchString(deptCol) {
			return "", nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid OBO departmentColumn %q", deptCol))
		}
		if obo.Department == "" {
			return "", nil, berr.New(berr.CodeForbidden, fmt.Sprintf("OBO user %q has no department assigned", obo.AccountID))
		}
		preds = append(preds, fmt.Sprintf("%s = :__bastion_obo_dept", quoteIdent(deptCol)))
		outParams["__bastion_obo_dept"] = obo.Department
	}
	if regCol := strings.TrimSpace(cfg.RowScope.RegionColumn); regCol != "" {
		if !validSQLIdentRe.MatchString(regCol) {
			return "", nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid OBO regionColumn %q", regCol))
		}
		if obo.Region == "" {
			return "", nil, berr.New(berr.CodeForbidden, fmt.Sprintf("OBO user %q has no region assigned", obo.AccountID))
		}
		preds = append(preds, fmt.Sprintf("%s = :__bastion_obo_region", quoteIdent(regCol)))
		outParams["__bastion_obo_region"] = obo.Region
	}

	if len(preds) == 0 {
		return rawSQL, params, nil
	}
	wrapped := fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_obo WHERE %s", cleanSQL, strings.Join(preds, " AND "))
	return wrapped, outParams, nil
}
