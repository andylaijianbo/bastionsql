package executor

import (
	"context"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/pythonsandbox"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

// PythonRunner is implemented by pythonsandbox.Runner and by test doubles.
type PythonRunner interface {
	Transform(ctx context.Context, script string, payload any, timeout time.Duration, memoryMB int) (pythonsandbox.Result, error)
}

// PythonTransformExecutor reads rows with a read-only SQL query, then passes
// them through an isolated Python transform process.
type PythonTransformExecutor struct {
	reader *SQLReadExecutor
	runner PythonRunner
}

func NewPythonTransformExecutor(reader *SQLReadExecutor, runner PythonRunner) *PythonTransformExecutor {
	return &PythonTransformExecutor{reader: reader, runner: runner}
}

func (e *PythonTransformExecutor) Kind() contract.CapabilityKind { return contract.KindPythonTransform }

func (e *PythonTransformExecutor) Execute(ctx context.Context, execCtx ExecutionContext) (ExecutionOutcome, error) {
	if err := execCtx.validateReadMode(e.Kind()); err != nil {
		return ExecutionOutcome{}, err
	}
	if e.runner == nil {
		return ExecutionOutcome{}, berr.New(berr.CodeDatasourceUnavailable, "Python transform sandbox is not enabled on this instance")
	}
	if execCtx.Definition == nil || execCtx.Definition.API.Python == nil || execCtx.Definition.API.Python.Script == "" {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "python-transform requires python.script")
	}
	res, err := e.reader.read(ctx, execCtx, e.Kind())
	if err != nil {
		return ExecutionOutcome{}, err
	}
	maxRows := contract.EffectiveMaxRows(execCtx.MaxRows)
	py := execCtx.Definition.API.Python
	transformTimeout := time.Duration(contract.EffectiveTimeoutMs(execCtx.TimeoutMs)) * time.Millisecond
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
