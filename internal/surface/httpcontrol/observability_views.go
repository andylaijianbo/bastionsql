package httpcontrol

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/andylaijianbo/bastionsql/internal/surface/httpx"
)

func (h *Handler) handleListInvocations(w http.ResponseWriter, r *http.Request) {
	if err := h.flushInvocations(r); err != nil {
		writeRes(w, r, nil, err)
		return
	}
	limit := 100
	if n, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && n > 0 && n <= 500 {
		limit = n
	}
	items, err := h.store.ListInvocationsByTrace(r.Context(), r.URL.Query().Get("traceId"), r.URL.Query().Get("apiId"), limit)
	if items == nil && err == nil {
		items = []store.InvocationRecord{}
	}
	writeRes(w, r, map[string]any{"items": items}, err)
}

func (h *Handler) handleListAudit(w http.ResponseWriter, r *http.Request) {
	items, err := h.store.ListAuditEvents(r.Context(), 200)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	var verifyErr error
	forceFull := r.URL.Query().Get("full") == "true"
	if !forceFull {
		verifyErr = h.store.VerifyAuditChainFast(r.Context())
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

func (h *Handler) handleSSEEvents(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord) {
	canAdmin := h.hasAnyPerm(r.Context(), actor, rbac.PermIAMManage, rbac.PermAPIApprove)
	canEdit := canAdmin || h.hasAnyPerm(r.Context(), actor, rbac.PermAPIEdit)
	canDS := canEdit || h.hasAnyPerm(r.Context(), actor, rbac.PermDatasourceManage)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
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
			if !canReceiveSSEEvent(ev.Type, canAdmin, canEdit, canDS) {
				continue
			}
			b, _ := json.Marshal(ev)
			_, _ = fmt.Fprintf(w, "event: domain\ndata: %s\n\n", b)
			flush()
		}
	}
}

func canReceiveSSEEvent(evType string, canAdmin, canEdit, canDS bool) bool {
	switch {
	case strings.HasPrefix(evType, "account."), strings.HasPrefix(evType, "author_token."),
		strings.HasPrefix(evType, "role."), strings.HasPrefix(evType, "webhook."),
		strings.HasPrefix(evType, "scim."):
		return canAdmin
	case strings.HasPrefix(evType, "consumer."), strings.HasPrefix(evType, "credential."),
		strings.HasPrefix(evType, "write_ticket."):
		return canEdit
	case strings.HasPrefix(evType, "datasource."):
		return canDS
	default:
		return true
	}
}
