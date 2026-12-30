package httpx

import (
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func TestMCPResourceAudiences(t *testing.T) {
	t.Run("configured public base preferred over spoofed Host and trailing slash trimmed", func(t *testing.T) {
		req := httptest.NewRequest("POST", "http://evil.example.com/mcp", nil)
		req.Host = "evil.example.com"
		got := MCPResourceAudiences(req, false, " https://data.example.com/ ", "")
		want := []string{"https://data.example.com/mcp"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("MCPResourceAudiences = %v, want %v", got, want)
		}
		if slices.Contains(got, "https://data.example.com") {
			t.Fatalf("MCP audiences must not include bare origin: %v", got)
		}
	})

	t.Run("multiple public bases", func(t *testing.T) {
		req := httptest.NewRequest("POST", "http://internal.local/mcp", nil)
		got := MCPResourceAudiences(req, false, "https://a.example.com/", "https://b.example.com")
		want := []string{"https://a.example.com/mcp", "https://b.example.com/mcp"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("MCPResourceAudiences = %v, want %v", got, want)
		}
	})

	t.Run("fallback to RequestOrigin when publicBases omitted or blank", func(t *testing.T) {
		req := httptest.NewRequest("POST", "https://origin.example.com:8443/mcp", nil)
		for _, tc := range [][]string{nil, {""}, {"  ", "/"}} {
			got := MCPResourceAudiences(req, false, tc...)
			want := []string{"https://origin.example.com:8443/mcp"}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("MCPResourceAudiences(%v) = %v, want %v", tc, got, want)
			}
		}
	})

	t.Run("trustProxy scheme forwarded", func(t *testing.T) {
		req := httptest.NewRequest("POST", "http://origin.example.com/mcp", nil)
		req.Header.Set("X-Forwarded-Proto", "https")
		got := MCPResourceAudiences(req, true)
		want := []string{"https://origin.example.com/mcp"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("MCPResourceAudiences trustProxy = %v, want %v", got, want)
		}
	})
}

func TestHTTPResourceAudiences(t *testing.T) {
	t.Run("configured public base preferred over spoofed Host and trailing slash trimmed", func(t *testing.T) {
		req := httptest.NewRequest("GET", "http://evil.example.com/svc/orders", nil)
		req.Host = "evil.example.com"
		got := HTTPResourceAudiences(req, false, " https://data.example.com/ ", "")
		want := []string{"https://data.example.com"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("HTTPResourceAudiences = %v, want %v", got, want)
		}
		for _, aud := range got {
			if strings.HasSuffix(aud, "/mcp") {
				t.Fatalf("HTTP audiences must not include /mcp resource: %v", got)
			}
		}
	})

	t.Run("multiple public bases", func(t *testing.T) {
		req := httptest.NewRequest("GET", "http://internal.local/svc/orders", nil)
		got := HTTPResourceAudiences(req, false, "https://a.example.com/", "https://b.example.com")
		want := []string{"https://a.example.com", "https://b.example.com"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("HTTPResourceAudiences = %v, want %v", got, want)
		}
	})

	t.Run("fallback to RequestOrigin when publicBases omitted or blank", func(t *testing.T) {
		req := httptest.NewRequest("GET", "https://origin.example.com:8443/svc/orders", nil)
		for _, tc := range [][]string{nil, {""}, {"  ", "/"}} {
			got := HTTPResourceAudiences(req, false, tc...)
			want := []string{"https://origin.example.com:8443"}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("HTTPResourceAudiences(%v) = %v, want %v", tc, got, want)
			}
		}
	})

	t.Run("non-nil empty slice when no base can be derived", func(t *testing.T) {
		got := HTTPResourceAudiences(nil, false)
		if got == nil || len(got) != 0 {
			t.Fatalf("expected non-nil empty slice for nil request, got %#v", got)
		}
		gotMCP := MCPResourceAudiences(nil, false)
		if gotMCP == nil || len(gotMCP) != 0 {
			t.Fatalf("expected non-nil empty slice for nil request, got %#v", gotMCP)
		}
	})
}
