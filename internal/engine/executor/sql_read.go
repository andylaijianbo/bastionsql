package executor

import (
	"context"
	"fmt"
	"strings"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
)

// SQLReadExecutor executes governed read-only SQL queries across PostgreSQL, MySQL, and SQLite.
type SQLReadExecutor struct {
	datasources *datasource.Registry
	analyzer    *sqlast.Analyzer
}

func NewSQLReadExecutor(datasources *datasource.Registry, analyzer *sqlast.Analyzer) *SQLReadExecutor {
	return &SQLReadExecutor{
		datasources: datasources,
		analyzer:    analyzer,
	}
}

func (e *SQLReadExecutor) Kind() contract.CapabilityKind {
	return contract.KindSQLRead
}

func (e *SQLReadExecutor) Execute(ctx context.Context, execCtx ExecutionContext) (ExecutionOutcome, error) {
	if e.datasources == nil || e.analyzer == nil {
		return ExecutionOutcome{}, berr.New(berr.CodeDatasourceUnavailable, "SQLReadExecutor is not initialized")
	}
	dsID := strings.TrimSpace(execCtx.DataSourceID)
	if dsID == "" {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "Data source ID is required for sql-read execution")
	}
	if strings.TrimSpace(execCtx.SQL) == "" {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "SQL query text is required for sql-read execution")
	}

	env := execCtx.Environment
	if env == "" {
		env = "prod"
	}

	rec, err := e.datasources.GetMetadata(ctx, dsID)
	if err != nil {
		return ExecutionOutcome{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to load datasource %q: %v", dsID, err), map[string]any{"retry": true})
	}
	if rec == nil {
		return ExecutionOutcome{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Data source %q not found", dsID))
	}
	dsEnv := rec.Environment
	if dsEnv == "" {
		dsEnv = "prod"
	}
	if dsEnv != env {
		return ExecutionOutcome{}, berr.New(
			berr.CodeForbidden,
			fmt.Sprintf("Data source %q is scoped to environment %q and cannot serve %q", dsID, dsEnv, env),
		)
	}

	analysis, err := e.analyzer.ValidateReadOnly(execCtx.SQL, rec.Dialect)
	if err != nil {
		return ExecutionOutcome{}, err
	}

	driverArgs, err := bindOrderedArgs(analysis.Bindings, execCtx.Params)
	if err != nil {
		return ExecutionOutcome{}, err
	}

	timeoutMs := execCtx.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = 3000
	}
	maxRows := execCtx.MaxRows
	if maxRows <= 0 {
		maxRows = 100
	}

	res, err := e.datasources.ExecuteReadOnly(ctx, dsID, analysis.DriverSQL, driverArgs, timeoutMs, maxRows)
	if err != nil {
		return ExecutionOutcome{}, err
	}

	return ExecutionOutcome{
		Rows:      res.Rows,
		RowCount:  res.RowCount,
		Truncated: res.Truncated,
		DriverSQL: res.DriverSQL,
	}, nil
}

func bindOrderedArgs(bindings []sqlast.ParamBinding, params map[string]any) ([]any, error) {
	args := make([]any, len(bindings))
	for i, b := range bindings {
		if params == nil {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Missing value for parameter %q", b.Name), map[string]any{"field": b.Name})
		}
		v, ok := params[b.Name]
		if !ok || v == nil {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Missing value for parameter %q", b.Name), map[string]any{"field": b.Name})
		}
		args[i] = v
	}
	return args, nil
}
