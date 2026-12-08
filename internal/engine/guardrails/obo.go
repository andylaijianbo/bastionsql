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

type OBOIdentity struct{ AccountID, Department, Region string }

func RejectSpoofedActorParams(params map[string]any) error {
	for k := range params {
		if strings.HasPrefix(k, "__actor_") || strings.HasPrefix(k, "__bastion_obo_") || strings.HasPrefix(k, "__bastion_ks_") {
			return berr.New(berr.CodeForbidden, fmt.Sprintf("Reserved internal identity/system parameter %q cannot be supplied by caller", k))
		}
	}
	return nil
}

func ResolveOBO(ctx context.Context, st store.Store, cfg *contract.AgenticConfig, delegatedToken string) (*OBOIdentity, error) {
	return ResolveOBOWithOIDC(ctx, st, cfg, delegatedToken, nil)
}

func ResolveOBOWithOIDC(ctx context.Context, st store.Store, cfg *contract.AgenticConfig, delegatedToken string, oidc *OIDCVerifier) (*OBOIdentity, error) {
	if cfg == nil || !cfg.OBOEnabled {
		return nil, nil
	}
	tok := strings.TrimSpace(delegatedToken)
	if tok == "" {
		if cfg.OBORequired {
			return nil, berr.New(berr.CodeOBORequired, "This API requires an X-Delegated-User-Token identifying the end user for row-level isolation").
				WithRemediation("provide_obo_token", "Supply a valid end-user bsql_a_* token or OIDC JWT in the X-Delegated-User-Token header.", false)
		}
		return nil, nil
	}
	if oidc != nil && strings.Count(tok, ".") == 2 && !strings.HasPrefix(tok, "bsql_a_") {
		return oidc.VerifyToken(ctx, tok)
	}
	if !strings.HasPrefix(tok, "bsql_a_") {
		return nil, berr.New(berr.CodeOBORequired, "Invalid X-Delegated-User-Token prefix; expected bsql_a_*")
	}
	acc, err := st.AuthenticateAuthorByTokenHash(ctx, hash.SHA256Hex([]byte(tok)))
	if err != nil {
		return nil, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Verify delegated user token: %v", err))
	}
	if acc == nil {
		return nil, berr.New(berr.CodeOBORequired, "Delegated user token is invalid, expired, or revoked")
	}
	return &OBOIdentity{AccountID: acc.ID, Department: acc.Department, Region: acc.Region}, nil
}

func ApplyOBORowScope(rawSQL, dialect string, cfg *contract.AgenticConfig, obo *OBOIdentity, params map[string]any) (string, map[string]any, error) {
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
	var preds []string
	for _, spec := range []struct{ col, val, param, label string }{
		{strings.TrimSpace(cfg.RowScope.DepartmentColumn), obo.Department, "__bastion_obo_dept", "department"},
		{strings.TrimSpace(cfg.RowScope.RegionColumn), obo.Region, "__bastion_obo_region", "region"},
	} {
		if spec.col == "" {
			continue
		}
		if !validSQLIdentRe.MatchString(spec.col) {
			return "", nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid OBO %s column %q", spec.label, spec.col))
		}
		if spec.val == "" {
			return "", nil, berr.New(berr.CodeForbidden, fmt.Sprintf("OBO user %q has no %s assigned", obo.AccountID, spec.label))
		}
		q, err := quoteIdent(dialect, spec.col)
		if err != nil {
			return "", nil, err
		}
		preds = append(preds, fmt.Sprintf("%s = :%s", q, spec.param))
		outParams[spec.param] = spec.val
	}
	if len(preds) == 0 {
		return rawSQL, params, nil
	}
	return fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_obo WHERE %s", cleanSQL, strings.Join(preds, " AND ")), outParams, nil
}
