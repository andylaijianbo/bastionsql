package migrations

import "embed"

// FS embeds all PostgreSQL and SQLite SQL migration scripts.
//
//go:embed postgres/*.sql sqlite/*.sql
var FS embed.FS
