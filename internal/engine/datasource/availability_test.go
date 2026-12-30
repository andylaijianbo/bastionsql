package datasource

import (
	"context"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

type unavailableStore struct {
	store.Store
	loads int
}

func (*unavailableStore) MutationSeq() uint64           { return 0 }
func (*unavailableStore) DatasourceMutationSeq() uint64 { return 0 }
func (s *unavailableStore) GetDatasource(context.Context, string) (*store.DatasourceRecord, *store.DatasourceConnection, error) {
	s.loads++
	return &store.DatasourceRecord{Dialect: "sqlite", Status: "unavailable"}, &store.DatasourceConnection{RawPath: ":memory:"}, nil
}

func TestUnavailableSourceIsCachedButExecutionIsBlocked(t *testing.T) {
	st := &unavailableStore{}
	reg := NewRegistry(st, NewNetGuard(nil, true))
	defer reg.Close()
	ctx := t.Context()
	for i := range 5 {
		var err error
		if i%2 == 0 {
			_, err = reg.ExecuteReadOnly(ctx, "biz", "SELECT 1", nil, 0, 0)
		} else {
			_, err = reg.ExecuteWrite(ctx, "biz", "DELETE FROM orders", nil, 0, 0, 0)
		}
		if err == nil || !strings.Contains(err.Error(), "currently unavailable") {
			t.Fatalf("attempt %d: %v", i, err)
		}
	}
	if _, err := reg.ExecuteWrite(ctx, "biz", "DELETE FROM orders", nil, 0, 0, 0); err == nil || !strings.Contains(err.Error(), "Circuit breaker open") {
		t.Fatalf("read/write failures must share a circuit: %v", err)
	}
	if n, err := reg.EstimateWriteRows(ctx, "biz", "DELETE FROM orders WHERE id=1", nil, 0); err != nil || n != 1 || st.loads != 1 {
		t.Fatalf("estimate=%d err=%v loads=%d", n, err, st.loads)
	}
}
