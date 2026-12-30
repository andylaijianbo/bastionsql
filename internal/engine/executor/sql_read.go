package executor

import (
	"context"
	"fmt"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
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
	if err := execCtx.validateReadMode(e.Kind()); err != nil {
		return ExecutionOutcome{}, err
	}
	return e.read(ctx, execCtx, e.Kind())
}

func (execCtx ExecutionContext) validateReadMode(kind contract.CapabilityKind) error {
	if execCtx.Mode != "" && execCtx.Mode != "consume" && execCtx.Mode != "debug" {
		return berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported execution mode %q for %s", execCtx.Mode, kind))
	}
	return nil
}

func (e *SQLReadExecutor) read(ctx context.Context, execCtx ExecutionContext, kind contract.CapabilityKind) (ExecutionOutcome, error) {
	if e == nil {
		return ExecutionOutcome{}, berr.New(berr.CodeDatasourceUnavailable, string(kind)+" executor is not initialized")
	}
	dsID, _, dialect, err := resolveSQLTarget(ctx, e.datasources, e.analyzer, execCtx, string(kind))
	if err != nil {
		return ExecutionOutcome{}, err
	}
	_, endAnalyze := startAnalyzeSpan(ctx, dsID, dialect, "read")
	analysis, err := e.analyzer.ValidateReadOnly(execCtx.SQL, dialect)
	endAnalyze.Finish(err, nil)
	if err != nil {
		return ExecutionOutcome{}, err
	}
	driverArgs, err := bindOrderedArgs(analysis.Bindings, execCtx.Params)
	if err != nil {
		return ExecutionOutcome{}, err
	}
	res, err := e.datasources.ExecuteReadOnly(ctx, dsID, analysis.DriverSQL, driverArgs, execCtx.TimeoutMs, execCtx.MaxRows)
	if err != nil {
		return ExecutionOutcome{}, err
	}
	return ExecutionOutcome{Rows: res.Rows, RowCount: res.RowCount, Truncated: res.Truncated, DriverSQL: res.DriverSQL}, nil
}
