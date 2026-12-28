package main

import (
	configassets "github.com/andylaijianbo/bastionsql/config"
	adrassets "github.com/andylaijianbo/bastionsql/docs/adr"
	"github.com/andylaijianbo/bastionsql/internal/app"
	"github.com/andylaijianbo/bastionsql/internal/cli"
	"github.com/andylaijianbo/bastionsql/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/web"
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
