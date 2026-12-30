package httpx

import (
	"encoding/json"
	"testing"
)

func TestOAuthMetadataShape(t *testing.T) {
	cases := []struct {
		name string
		got  map[string]any
		want string
	}{
		{
			name: "protected resource",
			got:  ProtectedResourceMetadata("https://data.example", "https://control.example"),
			want: `{"authorization_servers":["https://control.example"],"bearer_methods_supported":["header"],"resource":"https://data.example/mcp","scopes_supported":["api:*"]}`,
		},
		{
			name: "authorization server",
			got:  AuthorizationServerMetadata("https://control.example"),
			want: `{"authorization_endpoint":"https://control.example/oauth/authorize","code_challenge_methods_supported":["S256"],"grant_types_supported":["authorization_code","client_credentials","refresh_token"],"issuer":"https://control.example","registration_endpoint":"https://control.example/oauth/register","response_types_supported":["code"],"revocation_endpoint":"https://control.example/oauth/revoke","revocation_endpoint_auth_methods_supported":["client_secret_basic","client_secret_post","none"],"token_endpoint":"https://control.example/oauth/token","token_endpoint_auth_methods_supported":["client_secret_basic","client_secret_post","none"]}`,
		},
	}
	for _, tc := range cases {
		b, err := json.Marshal(tc.got)
		if err != nil {
			t.Fatal(err)
		}
		if string(b) != tc.want {
			t.Fatalf("%s metadata = %s, want %s", tc.name, b, tc.want)
		}
	}
}
