package sqlstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	"github.com/bastionsql/bastionsql/internal/store"
)

func (s *Store) RecordInvocation(ctx context.Context, inv store.InvocationRecord) error {
	return s.RecordInvocationsBatch(ctx, []store.InvocationRecord{inv})
}
func (s *Store) RecordInvocationsBatch(ctx context.Context, batch []store.InvocationRecord) error {
	if len(batch) == 0 {
		return nil
	}
	now := s.timeArg(time.Now().UTC())
	const cols = `INSERT INTO invocations (id, consumer_id, binding_id, api_id, release_no, environment, channel, outcome, error_code, duration_ms, row_count, returned_fields_json, param_hash, trace_id, created_at) VALUES `
	rowTuple := `(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ` + s.jsonCast("?") + `, ?, ?, ?)`

	execChunk := func(dbOrTx interface {
		ExecContext(context.Context, string, ...any) (sql.Result, error)
	}, chunk []store.InvocationRecord) error {
		var sb strings.Builder
		sb.Grow(len(cols) + len(chunk)*(len(rowTuple)+2))
		sb.WriteString(cols)
		args := make([]any, 0, len(chunk)*15)
		for i, inv := range chunk {
			if i > 0 {
				sb.WriteByte(',')
			}
			sb.WriteString(rowTuple)
			fj, err := marshalSlice(inv.ReturnedFields)
			if err != nil {
				return err
			}
			args = append(args, inv.ID, nullStr(inv.ConsumerID), nullStr(inv.BindingID), inv.APIID, inv.ReleaseNo, environment.Default(inv.Environment), inv.Channel, inv.Outcome, nullStr(inv.ErrorCode), inv.DurationMs, inv.RowCount, fj, inv.ParamHash, inv.TraceID, now)
		}
		_, err := dbOrTx.ExecContext(ctx, s.q(sb.String()), args...)
		return err
	}

	const maxChunk = 48
	if len(batch) <= maxChunk {
		return execChunk(s.db, batch)
	}
	tx, err := s.dialect.BeginWriteTx(ctx, s.db)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for off := 0; off < len(batch); off += maxChunk {
		end := min(off+maxChunk, len(batch))
		if err := execChunk(tx, batch[off:end]); err != nil {
			return err
		}
	}
	return tx.Commit()
}
func (s *Store) ListInvocations(ctx context.Context, apiID string, limit int) ([]store.InvocationRecord, error) {
	q, args := `SELECT id, consumer_id, binding_id, api_id, release_no, environment, channel, outcome, error_code, duration_ms, row_count, `+s.textCast("returned_fields_json")+`, param_hash, trace_id, created_at FROM invocations`, []any(nil)
	if apiID != "" {
		q, args = q+` WHERE api_id = ?`, append(args, apiID)
	}
	q += ` ORDER BY created_at DESC`
	if limit > 0 {
		q, args = q+` LIMIT ?`, append(args, limit)
	}
	return queryAll(ctx, s.ro(), s.q(q), func(r rowScanner) (store.InvocationRecord, error) {
		var inv store.InvocationRecord
		var consID, bindID, errCode sql.NullString
		var fieldsStr string
		var cAt flexTime
		err := r.Scan(&inv.ID, &consID, &bindID, &inv.APIID, &inv.ReleaseNo, &inv.Environment, &inv.Channel, &inv.Outcome, &errCode, &inv.DurationMs, &inv.RowCount, &fieldsStr, &inv.ParamHash, &inv.TraceID, &cAt)
		inv.ConsumerID, inv.BindingID, inv.ErrorCode, inv.CreatedAt = consID.String, bindID.String, errCode.String, cAt.T
		_ = json.Unmarshal([]byte(fieldsStr), &inv.ReturnedFields)
		return inv, err
	}, args...)
}

// PurgeInvocations removes invocation history older than the retention
// cutoff. Rows are selected first so the statement works on both SQLite and
// PostgreSQL without dialect-specific DELETE ... LIMIT syntax.
func (s *Store) PurgeInvocations(ctx context.Context, before time.Time, batch int) (int, error) {
	if batch <= 0 {
		batch = 1000
	}
	batch = min(batch, 500)
	rows, err := s.db.QueryContext(ctx, s.q(`SELECT id FROM invocations WHERE created_at < ? ORDER BY created_at LIMIT ?`), s.timeArg(before), batch)
	if err != nil {
		return 0, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return 0, err
		}
		ids = append(ids, id)
	}
	closeErr := rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	if closeErr != nil {
		return 0, closeErr
	}
	if len(ids) == 0 {
		return 0, nil
	}
	placeholders := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		placeholders[i] = "?"
		args[i] = id
	}
	res, err := s.db.ExecContext(ctx, s.q(`DELETE FROM invocations WHERE id IN (`+strings.Join(placeholders, ",")+`)`), args...)
	if err != nil {
		return 0, err
	}
	deleted, _ := res.RowsAffected()
	return int(deleted), nil
}
