package sqlstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/internal/kernel/environment"
	"github.com/andylaijianbo/bastionsql/internal/store"
)

// Invocation traffic filters. Authoring calls (Studio workflow debug and
// candidate acceptance steps) never represent consumer traffic. Smoke calls do
// reach real bindings, but they prove a release works, not that it is used.
const (
	sqlExcludeAuthoringChannels = "channel NOT IN ('" + store.ChannelWorkflowDebug + "','" + store.ChannelAcceptanceStep + "')"
	sqlExcludeSmokeChannels     = "channel NOT LIKE '" + store.SmokeChannelPrefix + "%'"
)

func (s *Store) RecordInvocation(ctx context.Context, inv store.InvocationRecord) error {
	return s.RecordInvocationsBatch(ctx, []store.InvocationRecord{inv})
}
func (s *Store) RecordInvocationsBatch(ctx context.Context, batch []store.InvocationRecord) error {
	if len(batch) == 0 {
		return nil
	}
	now := s.timeArg(time.Now().UTC())
	const cols = `INSERT INTO invocations (id, consumer_id, binding_id, api_id, release_no, environment, channel, outcome, error_code, duration_ms, row_count, response_bytes, agent_session_id, returned_fields_json, param_hash, trace_id, created_at) VALUES `
	rowTuple := `(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ` + s.jsonCast("?") + `, ?, ?, ?)`

	execChunk := func(dbOrTx interface {
		ExecContext(context.Context, string, ...any) (sql.Result, error)
	}, chunk []store.InvocationRecord) error {
		var sb strings.Builder
		sb.Grow(len(cols) + len(chunk)*(len(rowTuple)+2))
		sb.WriteString(cols)
		args := make([]any, 0, len(chunk)*17)
		for i, inv := range chunk {
			if i > 0 {
				sb.WriteByte(',')
			}
			sb.WriteString(rowTuple)
			fj, err := marshalSlice(inv.ReturnedFields)
			if err != nil {
				return err
			}
			created := now
			if !inv.CreatedAt.IsZero() {
				created = s.timeArg(inv.CreatedAt)
			}
			args = append(args, inv.ID, nullStr(inv.ConsumerID), nullStr(inv.BindingID), inv.APIID, inv.ReleaseNo, environment.Default(inv.Environment), inv.Channel, inv.Outcome, nullStr(inv.ErrorCode), inv.DurationMs, inv.RowCount, inv.ResponseBytes, inv.AgentSessionID, fj, inv.ParamHash, inv.TraceID, created)
		}
		_, err := dbOrTx.ExecContext(ctx, s.qDynamic(sb.String()+" ON CONFLICT(id) DO NOTHING"), args...)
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
	return s.ListInvocationsByTrace(ctx, "", apiID, limit)
}

func (s *Store) ListRecentConsumers(ctx context.Context, apiID, env string, since time.Time) ([]string, error) {
	const q = `SELECT DISTINCT consumer_id FROM invocations WHERE api_id = ? AND environment = ? AND created_at >= ? AND release_no > 0 AND ` + sqlExcludeAuthoringChannels + ` AND consumer_id IS NOT NULL ORDER BY consumer_id`
	return queryAll(ctx, s.ro(), s.q(q), func(r rowScanner) (string, error) {
		var id string
		err := r.Scan(&id)
		return id, err
	}, apiID, environment.Default(env), s.timeArg(since))
}

func (s *Store) ListInvocationsByTrace(ctx context.Context, traceID, apiID string, limit int) ([]store.InvocationRecord, error) {
	q, args := `SELECT id, consumer_id, binding_id, api_id, release_no, environment, channel, outcome, error_code, duration_ms, row_count, response_bytes, agent_session_id, `+s.textCast("returned_fields_json")+`, param_hash, trace_id, created_at FROM invocations`, []any(nil)
	var filters []string
	if apiID != "" {
		filters, args = append(filters, "api_id = ?"), append(args, apiID)
	}
	if traceID != "" {
		filters, args = append(filters, "trace_id = ?"), append(args, traceID)
	}
	if len(filters) > 0 {
		q += " WHERE " + strings.Join(filters, " AND ")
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
		err := r.Scan(&inv.ID, &consID, &bindID, &inv.APIID, &inv.ReleaseNo, &inv.Environment, &inv.Channel, &inv.Outcome, &errCode, &inv.DurationMs, &inv.RowCount, &inv.ResponseBytes, &inv.AgentSessionID, &fieldsStr, &inv.ParamHash, &inv.TraceID, &cAt)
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
	tx, err := s.dialect.BeginWriteTx(ctx, s.db)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, s.qDynamic(`DELETE FROM invocations WHERE id IN (`+strings.Join(placeholders, ",")+`)`), args...)
	if err != nil {
		return 0, err
	}
	deleted, _ := res.RowsAffected()
	if err = s.upsertGap(ctx, tx, "*", "retention", time.Unix(0, 0), before); err != nil {
		return 0, err
	}
	return int(deleted), tx.Commit()
}

func (s *Store) RecordInvocationGap(ctx context.Context, env string, first, last time.Time) error {
	return s.upsertGap(ctx, s.db, env, first.UTC().Format(time.DateOnly), first, last)
}
func (s *Store) upsertGap(ctx context.Context, db interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}, env, bucket string, first, last time.Time) error {
	_, err := db.ExecContext(ctx, s.q("INSERT INTO invocation_gaps(environment,bucket,first_at,last_at) VALUES(?,?,?,?) ON CONFLICT(environment,bucket) DO UPDATE SET first_at=CASE WHEN excluded.first_at<invocation_gaps.first_at THEN excluded.first_at ELSE invocation_gaps.first_at END,last_at=CASE WHEN excluded.last_at>invocation_gaps.last_at THEN excluded.last_at ELSE invocation_gaps.last_at END"), env, bucket, s.timeArg(first), s.timeArg(last))
	return err
}
func (s *Store) InvocationWindowIncomplete(ctx context.Context, env string, start, end time.Time) (bool, error) {
	var incomplete bool
	err := s.db.QueryRowContext(ctx, s.q("SELECT EXISTS(SELECT 1 FROM invocation_gaps WHERE environment IN (?, '*') AND last_at>=? AND first_at<?)"), env, s.timeArg(start), s.timeArg(end)).Scan(&incomplete)
	return incomplete, err
}
