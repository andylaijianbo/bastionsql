package adrassets

import "embed"

// FS embeds Architecture Decision Record 0031 referenced by approval-policy.yaml.
//
//go:embed 0031-*.md
var FS embed.FS
