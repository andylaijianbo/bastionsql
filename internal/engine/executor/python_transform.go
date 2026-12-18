package executor

import (
	"context"
	"fmt"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	"github.com/bastionsql/bastionsql/internal/engine/pythonsandbox"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
)

// PythonRunner is implemented by pythonsandbox.Runner and by test doubles.
type PythonRunner interface {
	Transform(ctx context.Context, script string, payload any, timeout time.Duration, memoryMB int) (pythonsandbox.Result, error)
}

// PythonTransformExecutor reads rows with a read-only SQL query, then passes
// them through an isolated Python transform process.
type PythonTransformExecutor struct {
	datasources *datasource.Registry
	analyzer    *sqlast.Analyzer
	runner      PythonRunner
}

func NewPythonTransformExecutor(datasources *datasource.Registry, analyzer *sqlast.Analyzer, runner PythonRunner) *PythonTransformExecutor {
	return &PythonTransformExecutor{datasources: datasources, analyzer: analyzer, runner: runner}
}

func (e *PythonTransformExecutor) Kind() contract.CapabilityKind { return contract.KindPythonTransform }

func (e *PythonTransformExecutor) Execute(ctx context.Context, execCtx ExecutionContext) (ExecutionOutcome, error) {
	if execCtx.Mode != "" && execCtx.Mode != "consume" && execCtx.Mode != "debug" {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported execution mode %q for python-transform", execCtx.Mode))
	}
	if e.runner == nil {
		return ExecutionOutcome{}, berr.New(berr.CodeDatasourceUnavailable, "Python transform sandbox is not enabled on this instance")
	}
	if execCtx.Definition == nil || execCtx.Definition.API.Python == nil || execCtx.Definition.API.Python.Script == "" {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "python-transform requires python.script")
	}
	dsID, _, dialect, err := resolveSQLTarget(ctx, e.datasources, e.analyzer, execCtx, "python-transform")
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

	py := execCtx.Definition.API.Python
	transformTimeout := time.Duration(timeoutMs) * time.Millisecond
	if py.TimeoutMs > 0 {
		transformTimeout = time.Duration(py.TimeoutMs) * time.Millisecond
	}
	out, err := e.runner.Transform(ctx, py.Script, map[string]any{
		"params": execCtx.Params, "rows": res.Rows, "truncated": res.Truncated,
	}, transformTimeout, py.MaxMemoryMB)
	if err != nil {
		return ExecutionOutcome{}, err
	}
	rows := out.Rows
	truncated := res.Truncated || out.Truncated
	if len(rows) > maxRows {
		rows = rows[:maxRows]
		truncated = true
	}
	return ExecutionOutcome{
		Rows: rows, RowCount: len(rows), Truncated: truncated, DriverSQL: res.DriverSQL,
		Metadata: map[string]any{"transform": "python", "inputRows": res.RowCount},
	}, nil
}
