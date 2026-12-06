package webui

import (
	"fmt"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strings"
)

// NewHandler serves the embedded React SPA bundle from dist/ inside assets.
func NewHandler(assets fs.FS) (http.Handler, error) {
	if assets == nil {
		return nil, fmt.Errorf("webui assets filesystem is required")
	}
	distFS, err := fs.Sub(assets, "dist")
	if err != nil {
		return nil, fmt.Errorf("sub web dist fs: %w", err)
	}
	indexHTML, err := fs.ReadFile(distFS, "index.html")
	if err != nil {
		return nil, fmt.Errorf("read embedded index.html: %w", err)
	}
	fileServer := http.FileServerFS(distFS)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.NotFound(w, r)
			return
		}

		cleanPath := path.Clean("/" + r.URL.Path)
		if isReservedBackendPrefix(cleanPath) {
			http.NotFound(w, r)
			return
		}

		rel := strings.TrimPrefix(cleanPath, "/")
		if rel == "" || rel == "index.html" {
			serveIndex(w, r, indexHTML)
			return
		}

		if strings.HasPrefix(cleanPath, "/assets/") {
			if info, err := fs.Stat(distFS, rel); err == nil && !info.IsDir() {
				if ext := path.Ext(rel); ext != "" {
					if ct := mime.TypeByExtension(ext); ct != "" {
						w.Header().Set("Content-Type", ct)
					}
				}
				fileServer.ServeHTTP(w, r)
				return
			}
			http.NotFound(w, r)
			return
		}

		if info, err := fs.Stat(distFS, rel); err == nil && !info.IsDir() {
			fileServer.ServeHTTP(w, r)
			return
		}

		serveIndex(w, r, indexHTML)
	}), nil
}

func isReservedBackendPrefix(p string) bool {
	for _, prefix := range []string{"/api", "/svc", "/auth", "/mcp", "/mcp-author", "/healthz", "/readyz", "/metrics"} {
		if p == prefix || strings.HasPrefix(p, prefix+"/") {
			return true
		}
	}
	return false
}

func serveIndex(w http.ResponseWriter, r *http.Request, indexHTML []byte) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(indexHTML)
	}
}
