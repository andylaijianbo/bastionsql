package executor

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
)

type ExecutionContext struct {
	APIID, Environment, Mode, DataSourceID, Dialect, DatasourceEnv, SQL, IdempotencyKey, ApprovalTicketID string
	Kind                                                                                                  contract.CapabilityKind
	Params                                                                                                map[string]any
	TimeoutMs, MaxRows                                                                                    int
	Definition                                                                                            *contract.APIDefinition
}

type ExecutionOutcome struct {
	Rows      []map[string]any `json:"rows"`
	RowCount  int              `json:"rowCount"`
	Truncated bool             `json:"truncated"`
	DriverSQL string           `json:"driverSql,omitempty"`
	Metadata  map[string]any   `json:"metadata,omitempty"`
}

type CapabilityExecutor interface {
	Kind() contract.CapabilityKind
	Execute(ctx context.Context, execCtx ExecutionContext) (ExecutionOutcome, error)
}

type Registry struct {
	mu   sync.Mutex
	snap atomic.Pointer[map[contract.CapabilityKind]CapabilityExecutor]
}

func NewRegistry(executors ...CapabilityExecutor) *Registry {
	m := make(map[contract.CapabilityKind]CapabilityExecutor, len(executors))
	for _, ex := range executors {
		if ex != nil {
			m[ex.Kind()] = ex
		}
	}
	reg := &Registry{}
	reg.snap.Store(&m)
	return reg
}

func (r *Registry) Register(ex CapabilityExecutor) {
	if ex == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	cur := r.snap.Load()
	next := make(map[contract.CapabilityKind]CapabilityExecutor, len(*cur)+1)
	for k, v := range *cur {
		next[k] = v
	}
	next[ex.Kind()] = ex
	r.snap.Store(&next)
}

func (r *Registry) Execute(ctx context.Context, execCtx ExecutionContext) (ExecutionOutcome, error) {
	if m := r.snap.Load(); m != nil {
		if ex, ok := (*m)[execCtx.Kind]; ok {
			return ex.Execute(ctx, execCtx)
		}
	}
	return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported or unregistered capability kind %q", execCtx.Kind))
}

func resolveSQLTarget(ctx context.Context, ds *datasource.Registry, an *sqlast.Analyzer, execCtx ExecutionContext, kind string) (dsID, env, dialect string, err error) {
	if ds == nil || an == nil {
		return "", "", "", berr.New(berr.CodeDatasourceUnavailable, kind+" executor is not initialized")
	}
	dsID = strings.TrimSpace(execCtx.DataSourceID)
	if dsID == "" || strings.TrimSpace(execCtx.SQL) == "" {
		return "", "", "", berr.New(berr.CodeValidationFailed, "Data source ID and SQL text are required for "+kind+" execution")
	}
	env = environment.Default(execCtx.Environment)
	dialect, dsEnv := execCtx.Dialect, execCtx.DatasourceEnv
	if dialect == "" || dsEnv == "" {
		rec, gErr := ds.GetMetadata(ctx, dsID)
		if gErr != nil {
			return "", "", "", berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to load datasource %q", dsID), gErr, map[string]any{"retry": true})
		}
		if rec == nil {
			return "", "", "", berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Data source %q not found", dsID))
		}
		dialect, dsEnv = rec.Dialect, rec.Environment
	}
	dsEnv = environment.Default(dsEnv)
	if dsEnv != env {
		return "", "", "", berr.New(berr.CodeForbidden, fmt.Sprintf("Data source %q belongs to %q and cannot serve %q", dsID, dsEnv, env))
	}
	return dsID, env, dialect, nil
}

func bindOrderedArgs(bindings []sqlast.ParamBinding, params map[string]any) ([]any, error) {
	if len(bindings) == 0 {
		return nil, nil
	}
	args := make([]any, len(bindings))
	for i, b := range bindings {
		v, ok := any(nil), false
		if params != nil {
			v, ok = params[b.Name]
		}
		if !ok {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Missing value for parameter %q", b.Name), map[string]any{"field": b.Name})
		}
		args[i] = v
	}
	return args, nil
}
