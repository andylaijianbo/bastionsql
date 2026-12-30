package sqlstore

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func (s *Store) UpsertComponent(ctx context.Context, c store.ComponentRecord) error {
	specStr := strings.TrimSpace(string(c.SpecJSON))
	if specStr == "" {
		specStr = "{}"
	}
	now := s.timeArg(time.Now().UTC())
	return s.execBump(ctx, "component.upserted", "", "", c.ID, `
		INSERT INTO api_components (id, kind, name, description, spec_json, created_by, created_at, updated_at)
		VALUES (?, ?, ?, ?, `+s.jsonCast("?")+`, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, name=excluded.name, description=excluded.description, spec_json=excluded.spec_json, updated_at=excluded.updated_at
	`, c.ID, c.Kind, c.Name, c.Description, specStr, defStr(c.CreatedBy, "system"), now, now)
}

func (s *Store) compCols() string {
	return `id, kind, name, description, ` + s.textCast("spec_json") + `, created_by, created_at, updated_at`
}

func scanComponent(r rowScanner) (store.ComponentRecord, error) {
	var c store.ComponentRecord
	var specStr string
	var cAt, uAt flexTime
	err := r.Scan(&c.ID, &c.Kind, &c.Name, &c.Description, &specStr, &c.CreatedBy, &cAt, &uAt)
	if specStr == "" {
		specStr = "{}"
	}
	c.SpecJSON, c.CreatedAt, c.UpdatedAt = json.RawMessage(specStr), cAt.T, uAt.T
	return c, err
}

func (s *Store) GetComponent(ctx context.Context, id string) (*store.ComponentRecord, error) {
	return queryOne(ctx, s.db, s.q(`SELECT `+s.compCols()+` FROM api_components WHERE id = ?`), scanComponent, id)
}

func (s *Store) ListComponents(ctx context.Context, kind string) ([]store.ComponentRecord, error) {
	q := `SELECT ` + s.compCols() + ` FROM api_components`
	var args []any
	if kind != "" {
		q += ` WHERE kind = ?`
		args = append(args, kind)
	}
	return queryAll(ctx, s.db, s.q(q+` ORDER BY updated_at DESC, id ASC`), scanComponent, args...)
}

func (s *Store) DeleteComponent(ctx context.Context, id string) error {
	return s.deleteByID(ctx, "api_components", "component.deleted", id)
}
