package executor

import (
	"context"
	"fmt"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
)

type SQLReadExecutor struct {
	datasources *datasource.Registry
	analyzer    *sqlast.Analyzer
}

func NewSQLReadExecutor(datasources *datasource.Registry, analyzer *sqlast.Analyzer) *SQLReadExecutor {
	return &SQLReadExecutor{datasources: datasources, analyzer: analyzer}
}

func (e *SQLReadExecutor) Kind() contract.CapabilityKind { return contract.KindSQLRead }

func (e *SQLReadExecutor) Execute(ctx context.Context, execCtx ExecutionContext) (ExecutionOutcome, error) {
	if execCtx.Mode != "" && execCtx.Mode != "consume" && execCtx.Mode != "debug" {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported execution mode %q for sql-read", execCtx.Mode))
	}
	dsID, _, dialect, err := resolveSQLTarget(ctx, e.datasources, e.analyzer, execCtx, "sql-read")
	if err != nil {
		return ExecutionOutcome{}, err
	}
	analysis, err := e.analyzer.ValidateReadOnly(execCtx.SQL, dialect)
	if err != nil {
		return ExecutionOutcome{}, err
	}
	driverArgs, err := bindOrderedArgs(analysis.Bindings, execCtx.Params)
	if err != nil {
		return ExecutionOutcome{}, err
	}
	timeoutMs, maxRows := execCtx.TimeoutMs, execCtx.MaxRows
	if timeoutMs <= 0 {
		timeoutMs = contract.DefaultTimeoutMs
	}
	if maxRows <= 0 {
		maxRows = contract.DefaultMaxRows
	}
	res, err := e.datasources.ExecuteReadOnly(ctx, dsID, analysis.DriverSQL, driverArgs, timeoutMs, maxRows)
	if err != nil {
		return ExecutionOutcome{}, err
	}
	return ExecutionOutcome{Rows: res.Rows, RowCount: res.RowCount, Truncated: res.Truncated, DriverSQL: res.DriverSQL}, nil
}
