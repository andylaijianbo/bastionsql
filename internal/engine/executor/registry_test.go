package executor_test

import (
	"context"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
)

type taggedReader string

func (taggedReader) Kind() contract.CapabilityKind { return contract.KindSQLRead }
func (r taggedReader) Execute(context.Context, executor.ExecutionContext) (executor.ExecutionOutcome, error) {
	return executor.ExecutionOutcome{DriverSQL: string(r)}, nil
}

func TestRegistryDispatch(t *testing.T) {
	reg := executor.NewRegistry(taggedReader("first"), nil, taggedReader("last"))
	req := executor.ExecutionContext{Kind: contract.KindSQLRead}
	if _, err := new(executor.Registry).Execute(t.Context(), req); err == nil {
		t.Fatal("empty registry accepted a request")
	}
	if _, err := reg.Execute(t.Context(), executor.ExecutionContext{Kind: "unknown"}); err == nil {
		t.Fatal("unknown kind was dispatched")
	}
	for range 4 {
		t.Run("concurrent", func(t *testing.T) {
			t.Parallel()
			if out, err := reg.Execute(t.Context(), req); err != nil || out.DriverSQL != "last" {
				t.Fatalf("dispatch = %+v, %v", out, err)
			}
		})
	}
}
