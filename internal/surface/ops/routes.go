package ops

import (
	"encoding/json"
	"net/http"
	"runtime"

	"github.com/bastionsql/bastionsql/internal/governance/policy"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
	"github.com/go-chi/chi/v5"
)

// ReadinessInfo describes live embedded subsystems surfaced by /readyz.
type ReadinessInfo struct {
	Mode         string
	Role         string
	WasmWarmupMs int64
	Policy       *policy.Policy
	Store        sqlite.MigrationStatus
}

// Mount registers /healthz and /readyz endpoints on the provided chi router.
func Mount(r chi.Router, info ReadinessInfo) {
	r.Get("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{
			"status":  "ok",
			"service": "bastionsql",
		})
	})

	r.Get("/readyz", func(w http.ResponseWriter, _ *http.Request) {
		if info.Policy == nil || info.Store.MigrationsApplied < 1 {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{
				"status":  "not_ready",
				"service": "bastionsql",
			})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"status":       "ready",
			"service":      "bastionsql",
			"mode":         info.Mode,
			"role":         info.Role,
			"goVersion":    runtime.Version(),
			"wasmWarmupMs": info.WasmWarmupMs,
			"policy": map[string]string{
				"version": info.Policy.Version,
				"adr":     info.Policy.ADR,
				"hash":    info.Policy.Hash,
				"source":  info.Policy.Source,
			},
			"store": info.Store,
		})
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
