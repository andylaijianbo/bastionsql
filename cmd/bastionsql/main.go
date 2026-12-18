package main

import (
	configassets "github.com/bastionsql/bastionsql/config"
	adrassets "github.com/bastionsql/bastionsql/docs/adr"
	"github.com/bastionsql/bastionsql/internal/app"
	"github.com/bastionsql/bastionsql/internal/cli"
	"github.com/bastionsql/bastionsql/internal/store/migrations"
	"github.com/bastionsql/bastionsql/web"
)

var (
	version = "dev"
	commit  = "none"
	date    = "unknown"
)

func main() {
	cli.Execute(app.Assets{
		WebFS:        web.Assets,
		MigrationsFS: migrations.FS,
		ConfigFS:     configassets.FS,
		AdrFS:        adrassets.FS,
		Version:      version,
		Commit:       commit,
		BuildDate:    date,
	})
}
