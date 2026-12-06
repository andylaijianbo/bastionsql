package web

import "embed"

// Assets embeds the compiled React 19 + Vite frontend bundle from web/dist.
//
//go:embed all:dist
var Assets embed.FS
