package httpcontrol

import (
	"errors"
	"io"
	"net/http"

	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
	"github.com/go-chi/chi/v5"
)

func (h *Handler) handleCandidateImpact(w http.ResponseWriter, r *http.Request) {
	if err := h.flushInvocations(r); err != nil {
		writeRes(w, r, nil, err)
		return
	}
	report, err := h.gov.CandidateImpact(r.Context(), chi.URLParam(r, "id"))
	writeRes(w, r, report, err)
}

func (h *Handler) decideCandidate(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord, decision string) {
	var body struct {
		Comment string `json:"comment"`
	}
	if r.Body != nil {
		if err := httpx.DecodeJSON(w, r, httpx.DefaultMaxJSONBytes, &body); err != nil && !errors.Is(err, io.EOF) {
			httpx.WriteError(w, r, berr.New(berr.CodeValidationFailed, "Request body must be valid JSON"))
			return
		}
	}
	cand, err := h.gov.ApproveCandidate(r.Context(), actor, governance.ViaHTTP, chi.URLParam(r, "id"), decision, body.Comment)
	writeRes(w, r, cand, err)
}

func (h *Handler) decideAccessRequest(w http.ResponseWriter, r *http.Request, actor *store.AccountRecord, decision string) {
	var body struct {
		Comment string `json:"comment"`
	}
	if r.Body != nil {
		if err := httpx.DecodeJSON(w, r, httpx.DefaultMaxJSONBytes, &body); err != nil && !errors.Is(err, io.EOF) {
			httpx.WriteError(w, r, berr.New(berr.CodeValidationFailed, "Request body must be valid JSON"))
			return
		}
	}
	req, binding, err := h.gov.ReviewAccessRequest(r.Context(), actor, governance.ViaHTTP, chi.URLParam(r, "id"), decision, body.Comment)
	if err == nil && binding != nil && h.execSvc != nil {
		h.execSvc.Catalog().Invalidate()
	}
	writeRes(w, r, map[string]any{"request": req, "binding": binding}, err)
}
