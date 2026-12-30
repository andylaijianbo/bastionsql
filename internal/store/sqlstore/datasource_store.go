package sqlstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func (s *Store) UpsertDatasource(ctx context.Context, rec store.DatasourceRecord, conn store.DatasourceConnection) error {
	raw, err := json.Marshal(conn)
	if err != nil {
		return fmt.Errorf("marshal datasource connection: %w", err)
	}
	sealed, err := s.keyRing.Encrypt(raw)
	if err != nil {
		return fmt.Errorf("encrypt datasource connection: %w", err)
	}
	now := s.timeArg(time.Now().UTC())
	env, status := environment.Default(rec.Environment), defStr(rec.Status, "unknown")
	return s.execBump(ctx, "datasource.upserted", "", "", env, `
		INSERT INTO datasources (id, name, dialect, environment, encrypted_connection, status, owner_team, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, dialect=excluded.dialect, environment=excluded.environment,
			status=excluded.status, encrypted_connection=excluded.encrypted_connection, owner_team=excluded.owner_team, updated_at=excluded.updated_at
	`, rec.ID, rec.Name, rec.Dialect, env, sealed, status, nullStr(rec.OwnerTeam), now, now)
}

func (s *Store) GetDatasource(ctx context.Context, id string) (*store.DatasourceRecord, *store.DatasourceConnection, error) {
	var rec store.DatasourceRecord
	var enc string
	var ot sql.NullString
	var cAt, uAt flexTime
	err := s.ro().QueryRowContext(ctx, s.q(`SELECT id, name, dialect, environment, encrypted_connection, status, owner_team, created_at, updated_at FROM datasources WHERE id = ?`), id).
		Scan(&rec.ID, &rec.Name, &rec.Dialect, &rec.Environment, &enc, &rec.Status, &ot, &cAt, &uAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	rec.OwnerTeam, rec.CreatedAt, rec.UpdatedAt = ot.String, cAt.T, uAt.T
	plain, _, err := s.keyRing.Decrypt(enc)
	if err != nil {
		return nil, nil, fmt.Errorf("decrypt datasource %q: %w", id, err)
	}
	var conn store.DatasourceConnection
	if err := json.Unmarshal(plain, &conn); err != nil {
		return nil, nil, fmt.Errorf("unmarshal datasource %q connection: %w", id, err)
	}
	return &rec, &conn, nil
}

func (s *Store) ListDatasources(ctx context.Context) ([]store.DatasourceRecord, error) {
	return queryAll(ctx, s.ro(), `SELECT id, name, dialect, environment, status, owner_team, created_at, updated_at FROM datasources ORDER BY id ASC`,
		func(r rowScanner) (store.DatasourceRecord, error) {
			var rec store.DatasourceRecord
			var ot sql.NullString
			var cAt, uAt flexTime
			err := r.Scan(&rec.ID, &rec.Name, &rec.Dialect, &rec.Environment, &rec.Status, &ot, &cAt, &uAt)
			rec.OwnerTeam, rec.CreatedAt, rec.UpdatedAt = ot.String, cAt.T, uAt.T
			return rec, err
		})
}

func (s *Store) ReEncryptAllDatasources(ctx context.Context) (int, error) {
	tx, err := s.dialect.BeginWriteTx(ctx, s.db)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()
	now := s.timeArg(time.Now().UTC())
	nDS, err := s.reEncryptTable(ctx, tx, "datasources", "encrypted_connection", "", now)
	if err != nil {
		return 0, err
	}
	nWH, err := s.reEncryptTable(ctx, tx, "webhooks", "encrypted_secret", "WHERE encrypted_secret != ''", now)
	if err != nil {
		return 0, err
	}
	return nDS + nWH, tx.Commit()
}

func (s *Store) reEncryptTable(ctx context.Context, tx *sql.Tx, table, col, where string, now any) (int, error) {
	q := `SELECT id, ` + col + ` FROM ` + table
	if where != "" {
		q += ` ` + where
	}
	if s.dialect.IsPG() {
		q += ` FOR UPDATE`
	}
	rows, err := tx.QueryContext(ctx, q)
	if err != nil {
		return 0, err
	}
	type item struct{ id, enc string }
	var items []item
	for rows.Next() {
		var it item
		if err := rows.Scan(&it.id, &it.enc); err != nil {
			_ = rows.Close()
			return 0, err
		}
		items = append(items, it)
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	upd, count := s.q(`UPDATE `+table+` SET `+col+` = ?, updated_at = ? WHERE id = ?`), 0
	for _, it := range items {
		newEnc, changed, err := s.keyRing.ReEncrypt(it.enc)
		if err != nil {
			return 0, err
		}
		if changed {
			if _, err := tx.ExecContext(ctx, upd, newEnc, now, it.id); err != nil {
				return 0, err
			}
			count++
		}
	}
	return count, nil
}
