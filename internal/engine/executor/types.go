package executor

import (
	"context"
	"fmt"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
)

type ExecutionContext struct {
	APIID, Environment, Mode, DataSourceID, Dialect, DatasourceEnv, SQL, IdempotencyKey, ApprovalTicketID string
	Kind                                                                                                  contract.CapabilityKind
	Params                                                                                                map[string]any
	TimeoutMs, MaxRows                                                                                    int
	Definition                                                                                            *contract.APIDefinition
	// ConsumerID and ActorID identify the caller (API consumer and, for
	// on-behalf-of calls, the end-user account). Write idempotency keys and
	// audit events are scoped to them.
	ConsumerID, ActorID string
}

// CallerPrincipal is the identity a write is attributed to: the consumer,
// qualified by the OBO account when present. Empty for internal callers.
func (c ExecutionContext) CallerPrincipal() string {
	if c.ActorID == "" {
		return c.ConsumerID
	}
	return c.ConsumerID + "/" + c.ActorID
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

// Registry is built once at startup. Concurrent calls only read the dispatch table.
type Registry struct {
	executors map[contract.CapabilityKind]CapabilityExecutor
}

func NewRegistry(executors ...CapabilityExecutor) *Registry {
	m := make(map[contract.CapabilityKind]CapabilityExecutor, len(executors))
	for _, ex := range executors {
		if ex != nil {
			m[ex.Kind()] = ex
		}
	}
	return &Registry{executors: m}
}

func (r *Registry) Execute(ctx context.Context, execCtx ExecutionContext) (ExecutionOutcome, error) {
	if ex, ok := r.executors[execCtx.Kind]; ok {
		return ex.Execute(ctx, execCtx)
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
		v, ok := params[b.Name]
		if !ok {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Missing value for parameter %q", b.Name), map[string]any{"field": b.Name})
		}
		args[i] = v
	}
	return args, nil
}
