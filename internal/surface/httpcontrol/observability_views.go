package httpcontrol

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/bastionsql/bastionsql/internal/store"
	"net/http"
	"strconv"
	"time"

	"github.com/bastionsql/bastionsql/internal/surface/httpx"
)

func (h *Handler) handleListInvocations(w http.ResponseWriter, r *http.Request) {
	if h.execSvc != nil {
		h.execSvc.FlushInvocations()
	}
	limit := 100
	if n, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && n > 0 && n <= 500 {
		limit = n
	}
	items, err := h.store.ListInvocationsByTrace(r.Context(), r.URL.Query().Get("traceId"), r.URL.Query().Get("apiId"), limit)
	writeRes(w, r, map[string]any{"items": items}, err)
}

func (h *Handler) handleListAudit(w http.ResponseWriter, r *http.Request) {
	items, err := h.store.ListAuditEvents(r.Context(), 200)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	var verifyErr error
	forceFull := r.URL.Query().Get("full") == "true" || len(items) < 200
	if !forceFull {
		if fv, ok := h.store.(interface{ VerifyAuditChainFast(context.Context) error }); ok {
			verifyErr = fv.VerifyAuditChainFast(r.Context())
		} else {
			verifyErr = h.store.VerifyAuditChain(r.Context())
		}
	} else {
		verifyErr = h.store.VerifyAuditChain(r.Context())
	}
	resp := map[string]any{"verifiedAt": time.Now().UTC(), "verified": verifyErr == nil, "count": len(items), "items": items}
	if r.URL.Query().Get("full") == "true" {
		missing, err := h.store.MissingGovernanceAudit(r.Context())
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if missing == nil {
			missing = []store.MissingAudit{}
		}
		resp["missingGovernanceAudit"] = missing
	}
	if verifyErr != nil {
		resp["verifyError"] = verifyErr.Error()
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

func (h *Handler) handleSSEEvents(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	if h.closeCh != nil {
		go func() {
			select {
			case <-h.closeCh:
				cancel()
			case <-ctx.Done():
			}
		}()
	}
	ch, err := h.store.EventBus().Subscribe(ctx)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	flusher, canFlush := w.(http.Flusher)
	flush := func() {
		if canFlush {
			flusher.Flush()
		}
	}
	_, _ = w.Write([]byte(": bastionsql-events-ready\n\n"))
	flush()
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-h.closeCh:
			return
		case <-ticker.C:
			_, _ = w.Write([]byte(": keepalive\n\n"))
			flush()
		case ev, ok := <-ch:
			if !ok {
				return
			}
			b, _ := json.Marshal(ev)
			_, _ = fmt.Fprintf(w, "event: domain\ndata: %s\n\n", b)
			flush()
		}
	}
}
