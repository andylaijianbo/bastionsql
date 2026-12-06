package configassets

import "embed"

// FS embeds the default repository approval policy configuration.
//
//go:embed approval-policy.yaml
var FS embed.FS
