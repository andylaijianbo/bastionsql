package datasource

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"time"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/jackc/pgx/v5"
)

var (
	whereWordRe     = regexp.MustCompile(`(?i)\bWHERE\b`)
	returningWordRe = regexp.MustCompile(`(?i)\bRETURNING\b`)
)

// WriteResult captures rows/affected count returned by a transactional DML write.
type WriteResult struct {
	Rows      []map[string]any `json:"rows"`
	RowCount  int              `json:"rowCount"`
	Truncated bool             `json:"truncated"`
	DriverSQL string           `json:"driverSql,omitempty"`
}

// EstimateWriteRows runs read-only EXPLAIN estimation on PG/MySQL or safe heuristic on SQLite.
func (r *Registry) EstimateWriteRows(
	ctx context.Context,
	dsID string,
	driverSQL string,
	driverArgs []any,
	timeoutMs int,
) (int, error) {
	if timeoutMs <= 0 {
		timeoutMs = 3000
	}
	rec, connCfg, err := r.store.GetDatasource(ctx, dsID)
	if err != nil {
		return 0, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to load datasource %q: %v", dsID, err), map[string]any{"retry": true})
	}
	if rec == nil || connCfg == nil {
		return 0, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Data source %q is not registered", dsID))
	}

	dialect := sqlast.NormalizeDialect(rec.Dialect)
	cleanSQL, err := sqlast.StripTrailingSemicolon(driverSQL, dialect)
	if err != nil {
		return 0, berr.New(berr.CodeSQLRejected, err.Error())
	}

	qCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()

	switch dialect {
	case "postgresql":
		return r.estimatePGWriteRows(qCtx, dsID, *connCfg, cleanSQL, driverArgs, timeoutMs)
	case "mysql":
		return r.estimateMySQLWriteRows(qCtx, dsID, *connCfg, cleanSQL, driverArgs)
	case "sqlite":
		if whereWordRe.MatchString(cleanSQL) {
			return 1, nil
		}
		return 10, nil
	default:
		return 0, berr.New(berr.CodeSQLRejected, fmt.Sprintf("Unsupported dialect %q", rec.Dialect))
	}
}

// ExecuteWrite executes a single DML statement inside a transaction on the target business database.
func (r *Registry) ExecuteWrite(
	ctx context.Context,
	dsID string,
	driverSQL string,
	driverArgs []any,
	timeoutMs int,
	maxRows int,
) (WriteResult, error) {
	if maxRows <= 0 {
		maxRows = 100
	}
	if timeoutMs <= 0 {
		timeoutMs = 3000
	}

	rec, connCfg, err := r.store.GetDatasource(ctx, dsID)
	if err != nil {
		return WriteResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to load datasource %q: %v", dsID, err), map[string]any{"retry": true})
	}
	if rec == nil || connCfg == nil {
		return WriteResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Data source %q is not registered", dsID))
	}
	if rec.Status == "unavailable" {
		return WriteResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Data source %q is unavailable", dsID), map[string]any{"retry": true})
	}

	dialect := sqlast.NormalizeDialect(rec.Dialect)
	cleanSQL, err := sqlast.StripTrailingSemicolon(driverSQL, dialect)
	if err != nil {
		return WriteResult{}, berr.New(berr.CodeSQLRejected, err.Error())
	}

	qCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()

	switch dialect {
	case "postgresql":
		return r.execPGWrite(qCtx, dsID, *connCfg, cleanSQL, driverArgs, timeoutMs, maxRows)
	case "mysql":
		return r.execMySQLWrite(qCtx, dsID, *connCfg, cleanSQL, driverArgs, maxRows)
	case "sqlite":
		return r.execSQLiteWrite(qCtx, dsID, *connCfg, cleanSQL, driverArgs, maxRows)
	default:
		return WriteResult{}, berr.New(berr.CodeSQLRejected, fmt.Sprintf("Unsupported dialect %q", rec.Dialect))
	}
}

func (r *Registry) estimatePGWriteRows(
	ctx context.Context,
	dsID string,
	conn store.DatasourceConnection,
	cleanSQL string,
	driverArgs []any,
	timeoutMs int,
) (int, error) {
	pool, err := r.getPGPool(ctx, dsID, conn)
	if err != nil {
		return 0, err
	}
	tx, err := pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return 0, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Open PG EXPLAIN tx: %v", err), map[string]any{"retry": true})
	}
	defer func() { _ = tx.Rollback(context.Background()) }()

	if _, err := tx.Exec(ctx, fmt.Sprintf(`SET LOCAL statement_timeout = %d`, timeoutMs)); err != nil {
		return 0, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Set statement_timeout: %v", err))
	}

	var rawPlan string
	if err := tx.QueryRow(ctx, "EXPLAIN (FORMAT JSON) "+cleanSQL, driverArgs...).Scan(&rawPlan); err != nil {
		return 0, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("PG EXPLAIN failed: %v", err))
	}
	_ = tx.Commit(ctx)
	return extractPGExplainPlanRows(rawPlan), nil
}

func (r *Registry) execPGWrite(
	ctx context.Context,
	dsID string,
	conn store.DatasourceConnection,
	cleanSQL string,
	driverArgs []any,
	timeoutMs int,
	maxRows int,
) (WriteResult, error) {
	pool, err := r.getPGPool(ctx, dsID, conn)
	if err != nil {
		return WriteResult{}, err
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return WriteResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Open PG write tx: %v", err), map[string]any{"retry": true})
	}
	defer func() { _ = tx.Rollback(context.Background()) }()

	if _, err := tx.Exec(ctx, fmt.Sprintf(`SET LOCAL statement_timeout = %d`, timeoutMs)); err != nil {
		return WriteResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Set write statement_timeout: %v", err))
	}

	var outRows []map[string]any
	var rowCount int
	var truncated bool

	if returningWordRe.MatchString(cleanSQL) {
		rows, err := tx.Query(ctx, cleanSQL, driverArgs...)
		if err != nil {
			return WriteResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("PG write query failed: %v", err))
		}
		descs := rows.FieldDescriptions()
		for rows.Next() {
			rowCount++
			if len(outRows) >= maxRows {
				truncated = true
				continue
			}
			vals, err := rows.Values()
			if err != nil {
				rows.Close()
				return WriteResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Read PG write row: %v", err))
			}
			rm := make(map[string]any, len(descs))
			for i, fd := range descs {
				rm[string(fd.Name)] = normalizePGValue(vals[i])
			}
			outRows = append(outRows, rm)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return WriteResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("PG write iteration failed: %v", err))
		}
		rows.Close()
	} else {
		tag, err := tx.Exec(ctx, cleanSQL, driverArgs...)
		if err != nil {
			return WriteResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("PG write execution failed: %v", err))
		}
		rowCount = int(tag.RowsAffected())
	}

	if err := tx.Commit(ctx); err != nil {
		return WriteResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Commit PG write tx: %v", err))
	}

	if outRows == nil {
		outRows = []map[string]any{}
	}
	return WriteResult{
		Rows:      outRows,
		RowCount:  rowCount,
		Truncated: truncated,
		DriverSQL: cleanSQL,
	}, nil
}

func (r *Registry) estimateMySQLWriteRows(
	ctx context.Context,
	dsID string,
	conn store.DatasourceConnection,
	cleanSQL string,
	driverArgs []any,
) (int, error) {
	db, err := r.getMySQLDB(dsID, conn)
	if err != nil {
		return 0, err
	}
	var rawPlan string
	if err := db.QueryRowContext(ctx, "EXPLAIN FORMAT=JSON "+cleanSQL, driverArgs...).Scan(&rawPlan); err != nil {
		return 1, nil
	}
	return extractMySQLExplainRows(rawPlan), nil
}

func (r *Registry) execMySQLWrite(
	ctx context.Context,
	dsID string,
	conn store.DatasourceConnection,
	cleanSQL string,
	driverArgs []any,
	maxRows int,
) (WriteResult, error) {
	db, err := r.getMySQLDB(dsID, conn)
	if err != nil {
		return WriteResult{}, err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return WriteResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Open MySQL write tx: %v", err), map[string]any{"retry": true})
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.ExecContext(ctx, cleanSQL, driverArgs...)
	if err != nil {
		return WriteResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("MySQL write execution failed: %v", err))
	}
	affected, _ := res.RowsAffected()
	if err := tx.Commit(); err != nil {
		return WriteResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Commit MySQL write tx: %v", err))
	}
	return WriteResult{
		Rows:      []map[string]any{},
		RowCount:  int(affected),
		Truncated: false,
		DriverSQL: cleanSQL,
	}, nil
}

func (r *Registry) execSQLiteWrite(
	ctx context.Context,
	dsID string,
	conn store.DatasourceConnection,
	cleanSQL string,
	driverArgs []any,
	maxRows int,
) (WriteResult, error) {
	r.mu.Lock()
	db := r.sqliteDBs[dsID]
	r.mu.Unlock()

	if db == nil {
		dsn := conn.RawPath
		if dsn == "" {
			dsn = conn.Database
		}
		if dsn == "" {
			return WriteResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("SQLite datasource %q has no handle", dsID))
		}
		opened, err := sql.Open("sqlite", dsn)
		if err != nil {
			return WriteResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Open SQLite datasource %q: %v", dsID, err))
		}
		opened.SetMaxOpenConns(1)
		r.mu.Lock()
		r.sqliteDBs[dsID] = opened
		r.mu.Unlock()
		db = opened
	}

	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return WriteResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Open SQLite write tx: %v", err))
	}
	defer func() { _ = tx.Rollback() }()

	var outRows []map[string]any
	var rowCount int
	var truncated bool

	if returningWordRe.MatchString(cleanSQL) {
		rows, err := tx.QueryContext(ctx, cleanSQL, driverArgs...)
		if err != nil {
			return WriteResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("SQLite write query failed: %v", err))
		}
		res, colErr := collectSQLRows(rows, maxRows, cleanSQL)
		_ = rows.Close()
		if colErr != nil {
			return WriteResult{}, colErr
		}
		outRows = res.Rows
		rowCount = res.RowCount
		truncated = res.Truncated
	} else {
		res, err := tx.ExecContext(ctx, cleanSQL, driverArgs...)
		if err != nil {
			return WriteResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("SQLite write execution failed: %v", err))
		}
		affected, _ := res.RowsAffected()
		rowCount = int(affected)
	}

	if err := tx.Commit(); err != nil {
		return WriteResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Commit SQLite write tx: %v", err))
	}
	if outRows == nil {
		outRows = []map[string]any{}
	}
	return WriteResult{
		Rows:      outRows,
		RowCount:  rowCount,
		Truncated: truncated,
		DriverSQL: cleanSQL,
	}, nil
}

func extractPGExplainPlanRows(raw string) int {
	var parsed []map[string]any
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil || len(parsed) == 0 {
		return 1
	}
	plan, ok := parsed[0]["Plan"].(map[string]any)
	if !ok {
		return 1
	}
	if rows, ok := plan["Plan Rows"].(float64); ok && rows >= 0 {
		return int(math.Round(rows))
	}
	return 1
}

func extractMySQLExplainRows(raw string) int {
	var parsed any
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return 1
	}
	if n, ok := findMySQLRows(parsed); ok && n >= 0 {
		return n
	}
	return 1
}

func findMySQLRows(v any) (int, bool) {
	switch node := v.(type) {
	case map[string]any:
		if tbl, ok := node["table"].(map[string]any); ok {
			for _, key := range []string{"rows_examined_per_scan", "rows_produced_per_join", "rows"} {
				if f, ok := tbl[key].(float64); ok && f >= 0 {
					return int(math.Round(f)), true
				}
			}
		}
		for _, child := range node {
			if n, ok := findMySQLRows(child); ok {
				return n, true
			}
		}
	case []any:
		sum := 0
		found := false
		for _, item := range node {
			if n, ok := findMySQLRows(item); ok {
				sum += n
				found = true
			}
		}
		return sum, found
	}
	return 0, false
}
