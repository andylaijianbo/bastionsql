package main

import (
	configassets "github.com/andylaijianbo/bastionsql/v2/config"
	adrassets "github.com/andylaijianbo/bastionsql/v2/docs/adr"
	"github.com/andylaijianbo/bastionsql/v2/internal/app"
	"github.com/andylaijianbo/bastionsql/v2/internal/cli"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/web"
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
