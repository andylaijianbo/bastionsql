package cli

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAPIClientDecodesErrorBodies(t *testing.T) {
	cases := []struct {
		name        string
		status      int
		body        string
		wantCode    string
		wantMessage string
		wantHint    string
	}{
		{
			name:   "rfc9457 problem",
			status: http.StatusNotFound,
			body: `{"type":"https://example/docs/errors.md#bastion_not_found","title":"Not Found","status":404,` +
				`"code":"BASTION_NOT_FOUND","detail":"API not found","remediationHint":"check the API id"}`,
			wantCode: "BASTION_NOT_FOUND", wantMessage: "API not found", wantHint: "check the API id",
		},
		{
			name:     "rfc9457 problem with title only",
			status:   http.StatusForbidden,
			body:     `{"title":"Forbidden","status":403,"code":"BASTION_FORBIDDEN"}`,
			wantCode: "BASTION_FORBIDDEN", wantMessage: "Forbidden",
		},
		{
			name:     "top-level wins over legacy envelope",
			status:   http.StatusConflict,
			body:     `{"code":"BASTION_CONFLICT","detail":"top","error":{"code":"BASTION_CONFLICT","message":"legacy","remediationHint":"legacy hint"}}`,
			wantCode: "BASTION_CONFLICT", wantMessage: "top", wantHint: "legacy hint",
		},
		{
			name:     "legacy envelope",
			status:   http.StatusBadRequest,
			body:     `{"error":{"code":"BASTION_VALIDATION","message":"name is required","remediationHint":"set name"}}`,
			wantCode: "BASTION_VALIDATION", wantMessage: "name is required", wantHint: "set name",
		},
		{
			name:     "oauth string error",
			status:   http.StatusBadRequest,
			body:     `{"error":"invalid_grant","error_description":"code expired"}`,
			wantCode: "invalid_grant", wantMessage: "code expired",
		},
		{
			name:        "non-json body",
			status:      http.StatusBadGateway,
			body:        "upstream exploded\n",
			wantMessage: "upstream exploded",
		},
		{
			name:        "empty body",
			status:      http.StatusServiceUnavailable,
			body:        "",
			wantMessage: "503 Service Unavailable",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			c := &apiClient{server: srv.URL, http: srv.Client()}
			_, err := c.do(context.Background(), http.MethodGet, "/api/v1/thing", nil, nil)
			var apiErr *apiError
			if !errors.As(err, &apiErr) {
				t.Fatalf("want *apiError, got %T %v", err, err)
			}
			if apiErr.StatusCode != tc.status || apiErr.Code != tc.wantCode || apiErr.Message != tc.wantMessage || apiErr.Hint != tc.wantHint {
				t.Fatalf("got status=%d code=%q message=%q hint=%q; want status=%d code=%q message=%q hint=%q",
					apiErr.StatusCode, apiErr.Code, apiErr.Message, apiErr.Hint, tc.status, tc.wantCode, tc.wantMessage, tc.wantHint)
			}
		})
	}
}
