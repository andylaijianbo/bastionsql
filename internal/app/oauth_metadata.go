package app

import (
	"net/http"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
	"github.com/go-chi/chi/v5"
)

// mountDataPlaneOAuthMetadata serves the public OAuth discovery documents on
// data-plane-only nodes, so MCP clients that receive a 401 from /mcp can find
// the authorization server without reaching the Control Plane first.
func mountDataPlaneOAuthMetadata(r chi.Router, trustProxy bool, controlBase string) {
	origin := func(req *http.Request) string {
		return httpx.RequestOrigin(req, trustProxy)
	}
	authServer := func(req *http.Request) string {
		if base := strings.TrimRight(strings.TrimSpace(controlBase), "/"); base != "" {
			return base
		}
		return origin(req)
	}
	prm := func(w http.ResponseWriter, req *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, httpx.ProtectedResourceMetadata(origin(req), authServer(req)))
	}
	asMeta := func(w http.ResponseWriter, req *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, httpx.AuthorizationServerMetadata(authServer(req)))
	}
	r.Get("/.well-known/oauth-protected-resource", prm)
	r.Get("/.well-known/oauth-protected-resource/mcp", prm)
	r.Get("/.well-known/oauth-authorization-server", asMeta)
}
