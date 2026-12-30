package governance

import (
	"context"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
)

// fallbackSQLDialects are tried in order when a capability's datasource is
// unknown or names a dialect the AST firewall cannot parse. Drafts routinely
// reference a datasource that does not exist yet, so validation must not hinge
// on resolving one.
var fallbackSQLDialects = []string{"postgresql", "mysql", "sqlite", "clickhouse", "trino", "sqlserver", "oracle"}

// validateCapabilitySQL runs the SQL AST firewall while the capability is still
// being authored, so an unsafe statement cannot enter review or a release. The
// executor keeps its own check as the second line of defense.
//
// Whatever a parser accepts and the policy refuses is always rejected here:
// writes on a read capability, DDL, multi-statement payloads, locking clauses
// and side-effect functions. SQL that no parser can read yet is rejected for a
// candidate (strict) and tolerated for a draft save, so half-written statements
// stay savable while work in progress.
func (s *Service) validateCapabilitySQL(ctx context.Context, ir *contract.CapabilityIR, strict bool) error {
	sql, readOnly, ok := sqlPolicyTarget(ir)
	if !ok {
		return nil
	}
	az := s.analyzer
	if az == nil {
		var err error
		if az, err = sqlast.NewAnalyzer(64, 2); err != nil {
			return err
		}
	}
	validate := func(dialect string) (sqlast.Analysis, error) {
		if readOnly {
			return az.ValidateReadOnly(sql, dialect)
		}
		return az.ValidateSingleWrite(sql, dialect)
	}

	if dialect := s.capabilityDialect(ctx, ir.DataSource); dialect != "" {
		an, err := validate(dialect)
		if err == nil || sqlPolicyDecided(an) {
			return err
		}
		if strict {
			return err
		}
		return nil
	}

	// The datasource is unknown, so accept the statement if any supported
	// dialect can read it. A statement every parser refuses is still reported.
	var policyErr, syntaxErr error
	for _, dialect := range fallbackSQLDialects {
		an, err := validate(dialect)
		if err == nil {
			return nil
		}
		if sqlPolicyDecided(an) {
			if policyErr == nil {
				policyErr = err
			}
		} else if syntaxErr == nil {
			syntaxErr = err
		}
	}
	if policyErr != nil {
		return policyErr
	}
	if strict {
		return syntaxErr
	}
	return nil
}

// sqlPolicyTarget reports the SQL a capability runs and whether it must be
// read-only. Capabilities without SQL (http-upstream, workflow) are skipped;
// an empty statement is left for later so a draft can be created before its
// query is written.
func sqlPolicyTarget(ir *contract.CapabilityIR) (sql string, readOnly, ok bool) {
	if ir == nil {
		return "", false, false
	}
	sql = strings.TrimSpace(ir.SQL)
	if sql == "" {
		return "", false, false
	}
	switch ir.Kind {
	case contract.KindSQLRead, contract.KindPythonTransform, contract.KindStarlarkTransform:
		return sql, true, true
	case contract.KindSQLWrite:
		return sql, false, true
	}
	return "", false, false
}

// sqlPolicyDecided is true when a dialect parsed the statement, so the error
// comes from policy (or from a statement type that is deliberately refused)
// rather than from the parser choking on incomplete text.
func sqlPolicyDecided(an sqlast.Analysis) bool {
	return an.IsValid || an.IsMultiple
}

// capabilityDialect resolves the parser dialect for a capability's datasource.
// It returns "" when the datasource is missing, unreadable or names a dialect
// the analyzer does not support.
func (s *Service) capabilityDialect(ctx context.Context, dataSourceID string) string {
	id := strings.TrimSpace(dataSourceID)
	if id == "" {
		return ""
	}
	ds, _, err := s.store.GetDatasource(ctx, id)
	if err != nil || ds == nil {
		return ""
	}
	dialect := sqlast.NormalizeDialect(ds.Dialect)
	for _, supported := range fallbackSQLDialects {
		if dialect == supported {
			return dialect
		}
	}
	return ""
}
