package app

import (
	"net/http"
	"strings"

	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/bastionsql/bastionsql/internal/surface/httpx"
	"github.com/go-chi/chi/v5"
)

// mountDataPlaneOAuthMetadata serves the public OAuth discovery documents on
// data-plane-only nodes, so MCP clients that receive a 401 from /mcp can find
// the authorization server without reaching the Control Plane first.
func mountDataPlaneOAuthMetadata(r chi.Router, trustProxy bool, controlBase string) {
	origin := func(req *http.Request) string {
		scheme := "http"
		if req.TLS != nil {
			scheme = "https"
		}
		if trustProxy {
			if protos := text.SplitCSV(req.Header.Get("X-Forwarded-Proto")); len(protos) > 0 {
				scheme = protos[0]
			}
		}
		return scheme + "://" + req.Host
	}
	authServer := func(req *http.Request) string {
		if base := strings.TrimRight(strings.TrimSpace(controlBase), "/"); base != "" {
			return base
		}
		return origin(req)
	}
	prm := func(w http.ResponseWriter, req *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"resource":                 origin(req) + "/mcp",
			"authorization_servers":    []string{authServer(req)},
			"scopes_supported":         []string{"api:*"},
			"bearer_methods_supported": []string{"header"},
		})
	}
	asMeta := func(w http.ResponseWriter, req *http.Request) {
		base := authServer(req)
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"issuer":                                base,
			"authorization_endpoint":                base + "/oauth/authorize",
			"token_endpoint":                        base + "/oauth/token",
			"registration_endpoint":                 base + "/oauth/register",
			"response_types_supported":              []string{"code"},
			"grant_types_supported":                 []string{"authorization_code", "client_credentials"},
			"code_challenge_methods_supported":      []string{"S256"},
			"token_endpoint_auth_methods_supported": []string{"client_secret_basic", "client_secret_post", "none"},
		})
	}
	r.Get("/.well-known/oauth-protected-resource", prm)
	r.Get("/.well-known/oauth-protected-resource/mcp", prm)
	r.Get("/.well-known/oauth-authorization-server", asMeta)
}
