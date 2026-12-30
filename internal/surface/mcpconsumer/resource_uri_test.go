package mcpconsumer

import "testing"

func TestContractResourceURIRoundTripsSpecialChars(t *testing.T) {
	for _, tc := range []struct{ env, apiID string }{
		{"prod", "orders"},
		{"prod", "orders/v2"},
		{"prod", "100%done"},
		{"prod", "a#b?c"},
		{"prod", "space id"},
	} {
		uri := contractResourceURI(tc.env, tc.apiID)
		env, id, ok := parseContractResourceURI(uri)
		if !ok || env != tc.env || id != tc.apiID {
			t.Fatalf("round trip failed for %+v via %s: got env=%q id=%q ok=%v", tc, uri, env, id, ok)
		}
	}
	// Legacy scheme and malformed URIs rejected.
	for _, bad := range []string{
		"bastionsql://contracts/prod/orders",
		"bastion://contracts/",
		"bastion://contracts/prod/",
		"bastion://contracts//orders",
		"bastion://contracts/prod/a%2Fb/extra%zz",
	} {
		if _, _, ok := parseContractResourceURI(bad); ok {
			t.Fatalf("expected %q to be rejected", bad)
		}
	}
}
