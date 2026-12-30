package webui_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/andylaijianbo/bastionsql/v2/internal/surface/webui"
)

func TestWebUIHandlerRoutingAnd404(t *testing.T) {
	mockFS := fstest.MapFS{
		"dist/index.html":     {Data: []byte("<!doctype html><html><title>BastionSQL</title></html>")},
		"dist/assets/app.js":  {Data: []byte("console.log('bastionsql');")},
		"dist/assets/app.css": {Data: []byte("body { color: #fff; }")},
	}

	h, err := webui.NewHandler(mockFS)
	if err != nil {
		t.Fatalf("NewHandler failed: %v", err)
	}

	t.Run("root serves html 200", func(t *testing.T) {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d", rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "text/html") {
			t.Fatalf("expected text/html content-type, got %q", ct)
		}
		if !strings.Contains(rec.Body.String(), "BastionSQL") {
			t.Fatalf("expected BastionSQL in body")
		}
	})

	t.Run("embedded js asset serves 200", func(t *testing.T) {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/assets/app.js", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d", rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "javascript") {
			t.Fatalf("expected javascript content-type, got %q", ct)
		}
	})

	t.Run("missing asset returns 404", func(t *testing.T) {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/assets/missing.js", nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404, got %d", rec.Code)
		}
	})

	t.Run("unknown api route returns 404 instead of SPA fallback", func(t *testing.T) {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/unknown", nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404, got %d", rec.Code)
		}
	})

	t.Run("device verification page serves SPA", func(t *testing.T) {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/auth/device?code=ABCD-1234", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d", rec.Code)
		}
		if !strings.Contains(rec.Body.String(), "BastionSQL") {
			t.Fatalf("expected SPA index in body")
		}
	})

	t.Run("device auth API path still returns 404", func(t *testing.T) {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/auth/device/token", nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404, got %d", rec.Code)
		}
	})
}
