package executor

import (
	"context"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/starlarktransform"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

// StarlarkRunner is implemented by starlarktransform.Runner and by test doubles.
type StarlarkRunner interface {
	Transform(ctx context.Context, script string, payload any, timeout time.Duration, maxSteps int) (starlarktransform.Result, error)
}

// StarlarkTransformExecutor reads rows with a read-only SQL query, then passes
// them through an embedded zero-IO Starlark transform.
type StarlarkTransformExecutor struct {
	reader *SQLReadExecutor
	runner StarlarkRunner
}

func NewStarlarkTransformExecutor(reader *SQLReadExecutor, runner StarlarkRunner) *StarlarkTransformExecutor {
	return &StarlarkTransformExecutor{reader: reader, runner: runner}
}

func (e *StarlarkTransformExecutor) Kind() contract.CapabilityKind {
	return contract.KindStarlarkTransform
}

func (e *StarlarkTransformExecutor) Execute(ctx context.Context, execCtx ExecutionContext) (ExecutionOutcome, error) {
	if err := execCtx.validateReadMode(e.Kind()); err != nil {
		return ExecutionOutcome{}, err
	}
	if e.runner == nil {
		return ExecutionOutcome{}, berr.New(berr.CodeDatasourceUnavailable, "Starlark transform runner is not configured on this instance")
	}
	if execCtx.Definition == nil || execCtx.Definition.API.Starlark == nil || execCtx.Definition.API.Starlark.Script == "" {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "starlark-transform requires starlark.script")
	}
	res, err := e.reader.read(ctx, execCtx, e.Kind())
	if err != nil {
		return ExecutionOutcome{}, err
	}
	maxRows := contract.EffectiveMaxRows(execCtx.MaxRows)
	sl := execCtx.Definition.API.Starlark
	transformTimeout := time.Duration(contract.EffectiveTimeoutMs(execCtx.TimeoutMs)) * time.Millisecond
	if sl.TimeoutMs > 0 {
		transformTimeout = time.Duration(sl.TimeoutMs) * time.Millisecond
	}
	out, err := e.runner.Transform(ctx, sl.Script, map[string]any{
		"params": execCtx.Params, "rows": res.Rows, "truncated": res.Truncated,
	}, transformTimeout, sl.MaxSteps)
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
		Metadata: map[string]any{"transform": "starlark", "inputRows": res.RowCount},
	}, nil
}
