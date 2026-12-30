package httpx

// ProtectedResourceMetadata is the RFC 9728 document for the MCP endpoint
// under resourceBase, protected by the authorization server at authServer.
func ProtectedResourceMetadata(resourceBase, authServer string) map[string]any {
	return map[string]any{
		"resource":                 resourceBase + "/mcp",
		"authorization_servers":    []string{authServer},
		"scopes_supported":         []string{"api:*"},
		"bearer_methods_supported": []string{"header"},
	}
}

// AuthorizationServerMetadata is the RFC 8414 document of the authorization
// server whose issuer and endpoints live under issuer.
func AuthorizationServerMetadata(issuer string) map[string]any {
	return map[string]any{
		"issuer":                                     issuer,
		"authorization_endpoint":                     issuer + "/oauth/authorize",
		"token_endpoint":                             issuer + "/oauth/token",
		"revocation_endpoint":                        issuer + "/oauth/revoke",
		"registration_endpoint":                      issuer + "/oauth/register",
		"response_types_supported":                   []string{"code"},
		"grant_types_supported":                      []string{"authorization_code", "client_credentials", "refresh_token"},
		"code_challenge_methods_supported":           []string{"S256"},
		"token_endpoint_auth_methods_supported":      []string{"client_secret_basic", "client_secret_post", "none"},
		"revocation_endpoint_auth_methods_supported": []string{"client_secret_basic", "client_secret_post", "none"},
	}
}
