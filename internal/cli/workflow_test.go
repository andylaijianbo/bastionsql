package cli

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
)

func TestDiffIncludesLifecycleAndExecutorChanges(t *testing.T) {
	before := contract.APIDefinition{API: contract.APIMeta{ID: "orders", Path: "/orders"}}
	after := before
	after.API.Deprecated = true
	after.API.SunsetAt = "2030-01-01"
	after.API.Cache = &contract.CacheConfig{Enabled: true}
	for _, field := range []string{"api.deprecated", "api.sunsetAt", "api.cache"} {
		found := false
		for _, path := range computeContractDiff(before, after) {
			if path == field {
				found = true
			}
		}
		if !found {
			t.Errorf("diff omitted %s", field)
		}
	}
}

func TestFailedAcceptanceIsCommandFailure(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"candidate":{"state":"PROPOSED"},"acceptance":{"passed":false,"cases":[]}}`))
	}))
	defer s.Close()
	if _, err := runCLI(t, "--server", s.URL, "review", "acceptance", "cand", "-o", "json"); err == nil {
		t.Fatal("failed assertions returned success")
	}
}
