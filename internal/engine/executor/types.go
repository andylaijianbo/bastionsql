package executor

import (
	"context"
	"fmt"
	"sync"

	"github.com/bastionsql/bastionsql/internal/contract"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
)

// ExecutionContext carries normalized capability execution inputs across HTTP, MCP, and Debug Run.
type ExecutionContext struct {
	APIID            string
	Environment      string
	Kind             contract.CapabilityKind
	Mode             string // "consume" | "debug" | "dry-run"
	DataSourceID     string
	SQL              string
	Params           map[string]any
	TimeoutMs        int
	MaxRows          int
	IdempotencyKey   string
	ApprovalTicketID string
	Definition       *contract.APIDefinition
}

// ExecutionOutcome is the uniform result returned by every CapabilityExecutor backend.
type ExecutionOutcome struct {
	Rows      []map[string]any `json:"rows"`
	RowCount  int              `json:"rowCount"`
	Truncated bool             `json:"truncated"`
	DriverSQL string           `json:"driverSql,omitempty"`
	Metadata  map[string]any   `json:"metadata,omitempty"`
}

// CapabilityExecutor defines the SPI implemented by sql-read, sql-write, and http-upstream.
type CapabilityExecutor interface {
	Kind() contract.CapabilityKind
	Execute(ctx context.Context, execCtx ExecutionContext) (ExecutionOutcome, error)
}

// Registry dispatches execution by CapabilityKind and fails closed on unknown kinds.
type Registry struct {
	mu        sync.RWMutex
	executors map[contract.CapabilityKind]CapabilityExecutor
}

func NewRegistry(executors ...CapabilityExecutor) *Registry {
	reg := &Registry{
		executors: make(map[contract.CapabilityKind]CapabilityExecutor, len(executors)),
	}
	for _, ex := range executors {
		if ex != nil {
			reg.executors[ex.Kind()] = ex
		}
	}
	return reg
}

func (r *Registry) Register(ex CapabilityExecutor) {
	if ex == nil {
		return
	}
	r.mu.Lock()
	r.executors[ex.Kind()] = ex
	r.mu.Unlock()
}

func (r *Registry) Execute(ctx context.Context, execCtx ExecutionContext) (ExecutionOutcome, error) {
	r.mu.RLock()
	ex, ok := r.executors[execCtx.Kind]
	r.mu.RUnlock()
	if !ok {
		return ExecutionOutcome{}, berr.New(
			berr.CodeValidationFailed,
			fmt.Sprintf("Unsupported or unregistered capability kind %q", execCtx.Kind),
		)
	}
	return ex.Execute(ctx, execCtx)
}
