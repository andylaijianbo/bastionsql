package httpcontrol

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
)

func (h *Handler) loadCatalogContracts(r *http.Request) (string, []contract.EffectiveContract, string, error) {
	qAPI, qEnv := strings.TrimSpace(r.URL.Query().Get("apiId")), strings.TrimSpace(r.URL.Query().Get("env"))
	var releases []store.ReleaseRecord
	if r.URL.Query().Has("version") {
		rel, err := h.catalogVersion(r)
		if err != nil {
			return "", nil, "", err
		}
		releases = []store.ReleaseRecord{*rel}
	} else {
		var err error
		releases, err = h.store.ListActiveReleases(r.Context())
		if err != nil {
			return "", nil, "", err
		}
	}
	contracts := make([]contract.EffectiveContract, 0, len(releases))
	for _, rel := range releases {
		if (qAPI != "" && rel.APIID != qAPI) || (qEnv != "" && rel.Environment != qEnv) {
			continue
		}
		_, ir, err := contract.CompileStored(rel.APIID, rel.DefinitionJSON)
		if err != nil {
			continue
		}
		contracts = append(contracts, contract.ProjectEffectiveFields(ir, rel.Environment, nil, store.DefaultBindingRateLimitPerMin))
	}
	baseURL := ""
	if h.sysInfo != nil {
		baseURL = strings.TrimRight(strings.TrimSpace(h.sysInfo.DataPlaneURL()), "/")
	}
	if baseURL == "" {
		baseURL = httpx.RequestOrigin(r, h.trustProxy)
	}
	return baseURL, contracts, qEnv, nil
}

func (h *Handler) handleCatalogOpenAPI(w http.ResponseWriter, r *http.Request) {
	baseURL, contracts, _, err := h.loadCatalogContracts(r)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	raw, err := contract.BuildConsumerOpenAPI(baseURL, contracts)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}

func (h *Handler) handleCatalogExport(w http.ResponseWriter, r *http.Request) {
	format := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("format")))
	if format == "" {
		format = "postman"
	}
	if err := contract.ValidateExportFormat(format); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	baseURL, contracts, qEnv, err := h.loadCatalogContracts(r)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	var raw []byte
	ext, contentType := "json", "application/json; charset=utf-8"
	if format == "bruno" {
		raw, err = contract.BuildBrunoCollection(baseURL, contracts)
		ext, contentType = "zip", "application/zip"
	} else {
		raw, err = contract.BuildPostmanCollection(baseURL, contracts)
	}
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	name := qEnv
	if name == "" {
		name = "all"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=\"bastionsql-%s-%s.%s\"", format, name, ext))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}
