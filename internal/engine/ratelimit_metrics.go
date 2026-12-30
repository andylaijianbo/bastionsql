package engine

import (
	"sync/atomic"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// releaseDatasource returns the datasource of the API being invoked. It runs
// only on the rate-limit rejection path, before the release is otherwise
// compiled, so a cold catalog costs one definition parse per rejection.
func releaseDatasource(apiID string, rel *store.ReleaseRecord, compiled *CompiledRoute) string {
	if compiled != nil && compiled.IR != nil {
		return compiled.IR.DataSource
	}
	if rel == nil {
		return ""
	}
	if _, ir, err := contract.CompileStored(apiID, rel.DefinitionJSON); err == nil && ir != nil {
		return ir.DataSource
	}
	return ""
}

// countRateLimitRejection counts a call refused by a request-rate, quota or
// row/byte budget limit against the datasource the API reads.
func (s *ExecutionService) countRateLimitRejection(dsID string) {
	if dsID == "" {
		return
	}
	c, ok := s.dsRateLimited.Load(dsID)
	if !ok {
		c, _ = s.dsRateLimited.LoadOrStore(dsID, new(atomic.Uint64))
	}
	c.(*atomic.Uint64).Add(1)
}

// DatasourceRateLimitRejections snapshots rate-limit rejections per
// datasource ID since process start. Datasources never rate limited are absent.
func (s *ExecutionService) DatasourceRateLimitRejections() map[string]uint64 {
	out := map[string]uint64{}
	s.dsRateLimited.Range(func(k, v any) bool {
		out[k.(string)] = v.(*atomic.Uint64).Load()
		return true
	})
	return out
}
