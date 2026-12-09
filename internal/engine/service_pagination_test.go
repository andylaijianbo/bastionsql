package engine

import (
	"testing"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine/executor"
	"github.com/bastionsql/bastionsql/internal/store"
)

func TestFinalizeResponseKeepsCursorWhenRequestedFieldsOmitOrderBy(t *testing.T) {
	svc := &ExecutionService{paramKey: []byte("test-param-hash-key-0123456789")}
	eff := contract.EffectiveContract{
		EffectiveFields: []contract.FieldDef{
			{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed},
			{Name: "name", Type: "TEXT", Permission: contract.FieldAllowed},
		},
		ExplicitFields: true,
	}
	pg := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "id", Direction: "asc"}}}
	outcome := executor.ExecutionOutcome{
		Rows:      []map[string]any{{"id": int64(1), "name": "a"}, {"id": int64(2), "name": "b"}},
		Truncated: true,
	}
	resp, err := svc.finalizeResponse(outcome, eff, []string{"name"}, 0, pg, &store.ReleaseRecord{ReleaseNo: 1}, "orders", "prod", "trace", false)
	if err != nil {
		t.Fatalf("finalizeResponse: %v", err)
	}
	if resp.Meta.NextCursor == "" {
		t.Fatalf("expected a next cursor even though the response rows omit the orderBy column: %+v", resp.Meta)
	}
	if _, has := resp.Data[0]["id"]; has {
		t.Fatalf("requested fields must still control the response shape: %+v", resp.Data[0])
	}
}
