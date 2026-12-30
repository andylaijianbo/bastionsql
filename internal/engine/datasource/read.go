package datasource

import (
	"context"
	"database/sql"
	"fmt"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/jackc/pgx/v5/pgtype"
)

type QueryResult struct {
	Rows      []map[string]any `json:"rows"`
	RowCount  int              `json:"rowCount"`
	Truncated bool             `json:"truncated"`
	DriverSQL string           `json:"driverSql,omitempty"`
}

func (r *Registry) ExecuteReadOnly(ctx context.Context, dsID, driverSQL string, driverArgs []any, timeoutMs, maxRows int) (res QueryResult, err error) {
	ctx, finish := r.startCallSpan(ctx, dsID, "read")
	defer func() { finish(res, err) }()
	return r.withCircuit(dsID, func() (QueryResult, error) {
		return r.executeReadOnlyInner(ctx, dsID, driverSQL, driverArgs, contract.EffectiveTimeoutMs(timeoutMs), contract.EffectiveMaxRows(maxRows))
	})
}

func (r *Registry) executeReadOnlyInner(ctx context.Context, dsID, driverSQL string, driverArgs []any, timeoutMs, maxRows int) (QueryResult, error) {
	ent, cleanSQL, err := r.prepareSQL(ctx, dsID, driverSQL, true)
	if err != nil {
		return QueryResult{}, err
	}
	qCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	switch ent.driver {
	case "sqlite":
		return r.execSQLiteReadOnly(qCtx, dsID, *ent.conn, cleanSQL, driverArgs, maxRows)
	case "clickhouse":
		return r.execClickHouseReadOnly(qCtx, dsID, *ent.conn, ent.fp, cleanSQL, driverArgs, timeoutMs, maxRows)
	case "trino":
		return r.execTrinoReadOnly(qCtx, dsID, *ent.conn, ent.fp, cleanSQL, driverArgs, timeoutMs, maxRows)
	case "sqlserver":
		return r.execSQLServerReadOnly(qCtx, dsID, *ent.conn, ent.fp, cleanSQL, driverArgs, timeoutMs, maxRows)
	case "oracle":
		return r.execOracleReadOnly(qCtx, dsID, *ent.conn, ent.fp, cleanSQL, driverArgs, timeoutMs, maxRows)
	}
	db, err := r.getNetworkSQLDBWithFP(qCtx, ent.driver, dsID, *ent.conn, ent.fp)
	if err != nil {
		return QueryResult{}, err
	}
	if ent.driver == "starrocks" {
		// StarRocks and Doris do not expose MySQL's read-only transaction
		// semantics. The AST firewall still restricts the statement to SELECT
		// and the datasource account should be read-only.
		boundedSQL := fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_bounded LIMIT %d", cleanSQL, maxRows+1)
		rows, err := db.QueryContext(qCtx, boundedSQL, driverArgs...)
		if err != nil {
			return QueryResult{}, wrapQueryErr(qCtx, err, timeoutMs, "Database query execution failed")
		}
		defer func() { _ = rows.Close() }()
		return collectSQLRows(rows, maxRows, boundedSQL)
	}
	tx, err := db.BeginTx(qCtx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return QueryResult{}, berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to open read-only transaction on datasource %q", dsID), err, map[string]any{"retry": true})
	}
	defer func() { _ = tx.Rollback() }()
	var boundedSQL string
	if ent.driver == "postgresql" {
		if _, err := tx.ExecContext(qCtx, fmt.Sprintf(`SET LOCAL statement_timeout = %d`, timeoutMs)); err != nil {
			return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, "Set statement_timeout on read-only transaction", err)
		}
		boundedSQL = fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_bounded LIMIT $%d", cleanSQL, len(driverArgs)+1)
	} else {
		_, _ = tx.ExecContext(qCtx, fmt.Sprintf(`SET SESSION max_execution_time = %d`, timeoutMs))
		boundedSQL = fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_bounded LIMIT ?", cleanSQL)
	}
	args := appendArg(driverArgs, maxRows+1)
	rows, err := tx.QueryContext(qCtx, boundedSQL, args...)
	if err != nil {
		return QueryResult{}, wrapQueryErr(qCtx, err, timeoutMs, "Database query execution failed")
	}
	defer func() { _ = rows.Close() }()
	res, err := collectSQLRows(rows, maxRows, boundedSQL)
	if err != nil {
		return QueryResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, fmt.Sprintf("Commit read-only transaction on datasource %q", dsID), err)
	}
	return res, nil
}

func (r *Registry) execClickHouseReadOnly(ctx context.Context, dsID string, conn store.DatasourceConnection, fp, cleanSQL string, driverArgs []any, timeoutMs, maxRows int) (QueryResult, error) {
	db, err := r.getNetworkSQLDBWithFP(ctx, "clickhouse", dsID, conn, fp)
	if err != nil {
		return QueryResult{}, err
	}
	// ClickHouse has no MySQL-style transaction here, and the SQL is already
	// restricted to SELECT by the AST firewall.
	boundedSQL := fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_bounded LIMIT %d", cleanSQL, maxRows+1)
	rows, err := db.QueryContext(ctx, boundedSQL, driverArgs...)
	if err != nil {
		return QueryResult{}, wrapQueryErr(ctx, err, timeoutMs, "ClickHouse query execution failed")
	}
	defer func() { _ = rows.Close() }()
	return collectSQLRows(rows, maxRows, boundedSQL)
}

func (r *Registry) execTrinoReadOnly(ctx context.Context, dsID string, conn store.DatasourceConnection, fp, cleanSQL string, driverArgs []any, timeoutMs, maxRows int) (QueryResult, error) {
	db, err := r.getNetworkSQLDBWithFP(ctx, "trino", dsID, conn, fp)
	if err != nil {
		return QueryResult{}, err
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return QueryResult{}, berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to open read-only transaction on datasource %q", dsID), err, map[string]any{"retry": true})
	}
	defer func() { _ = tx.Rollback() }()
	boundedSQL, err := boundedTopLevelSQL(cleanSQL, "trino", maxRows)
	if err != nil {
		return QueryResult{}, err
	}
	rows, err := tx.QueryContext(ctx, boundedSQL, driverArgs...)
	if err != nil {
		return QueryResult{}, wrapQueryErr(ctx, err, timeoutMs, "Trino query execution failed")
	}
	res, err := collectSQLRows(rows, maxRows, boundedSQL)
	_ = rows.Close()
	if err != nil {
		return QueryResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, fmt.Sprintf("Commit read-only transaction on datasource %q", dsID), err)
	}
	return res, nil
}

func (r *Registry) execSQLServerReadOnly(ctx context.Context, dsID string, conn store.DatasourceConnection, fp, cleanSQL string, driverArgs []any, timeoutMs, maxRows int) (QueryResult, error) {
	db, err := r.getNetworkSQLDBWithFP(ctx, "sqlserver", dsID, conn, fp)
	if err != nil {
		return QueryResult{}, err
	}
	boundedSQL, err := boundedTopLevelSQL(cleanSQL, "sqlserver", maxRows)
	if err != nil {
		return QueryResult{}, err
	}
	rows, err := db.QueryContext(ctx, boundedSQL, driverArgs...)
	if err != nil {
		return QueryResult{}, wrapQueryErr(ctx, err, timeoutMs, "SQL Server query execution failed")
	}
	defer func() { _ = rows.Close() }()
	return collectSQLRows(rows, maxRows, boundedSQL)
}

func (r *Registry) execOracleReadOnly(ctx context.Context, dsID string, conn store.DatasourceConnection, fp, cleanSQL string, driverArgs []any, timeoutMs, maxRows int) (QueryResult, error) {
	db, err := r.getNetworkSQLDBWithFP(ctx, "oracle", dsID, conn, fp)
	if err != nil {
		return QueryResult{}, err
	}
	// go-ora rejects TxOptions{ReadOnly: true}, so open a plain transaction and
	// make SET TRANSACTION READ ONLY its first statement. Oracle then rejects
	// any DML in the transaction until it ends. A failure here never falls back
	// to an unguarded query.
	tx, err := db.BeginTx(ctx, &sql.TxOptions{})
	if err != nil {
		return QueryResult{}, berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to open read-only transaction on datasource %q", dsID), err, map[string]any{"retry": true})
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, oracleReadOnlyTxSQL); err != nil {
		if ctx.Err() != nil {
			return QueryResult{}, wrapQueryErr(ctx, err, timeoutMs, "Oracle read-only transaction setup failed")
		}
		return QueryResult{}, berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to start read-only transaction on datasource %q", dsID), err, map[string]any{"retry": true})
	}
	boundedSQL := oracleBoundedSQL(cleanSQL, maxRows)
	rows, err := tx.QueryContext(ctx, boundedSQL, driverArgs...)
	if err != nil {
		return QueryResult{}, wrapQueryErr(ctx, err, timeoutMs, "Oracle query execution failed")
	}
	res, err := collectSQLRows(rows, maxRows, boundedSQL)
	_ = rows.Close()
	if err != nil {
		return QueryResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, fmt.Sprintf("Commit read-only transaction on datasource %q", dsID), err)
	}
	return res, nil
}

// oracleReadOnlyTxSQL must be the first statement of the Oracle transaction.
const oracleReadOnlyTxSQL = "SET TRANSACTION READ ONLY"

func oracleBoundedSQL(cleanSQL string, maxRows int) string {
	return fmt.Sprintf("SELECT * FROM (\n%s\n) bastion_bounded WHERE ROWNUM <= %d", cleanSQL, maxRows+1)
}

// boundedTopLevelSQL limits a SQL Server or Trino query to maxRows+1 rows at
// its own top level, which keeps ORDER BY and CTEs intact (a derived-table
// wrapper drops or rejects them). collectSQLRows still caps the rows read when
// the query keeps a limit that cannot be tightened.
func boundedTopLevelSQL(cleanSQL, dialect string, maxRows int) (string, error) {
	bounded, err := sqlast.BoundRowLimit(cleanSQL, dialect, maxRows+1)
	if err != nil {
		return "", berr.Internal(berr.CodeSQLRejected, "Query cannot be bounded for read-only execution", err)
	}
	return bounded, nil
}

func appendArg(driverArgs []any, tail any) []any {
	args := make([]any, len(driverArgs)+1)
	copy(args, driverArgs)
	args[len(driverArgs)] = tail
	return args
}

func collectSQLRows(rows *sql.Rows, maxRows int, driverSQL string) (QueryResult, error) {
	return collectRows(rows, maxRows, 0, driverSQL)
}

// collectRows scans at most maxRows rows into the result. When countCap > 0 it
// keeps counting rows after maxRows until the cap is exceeded (reporting
// countCap+1), so a write can enforce an affected-row limit without buffering
// an unbounded result. With countCap == 0 it stops at the first extra row.
func collectRows(rows *sql.Rows, maxRows, countCap int, driverSQL string) (QueryResult, error) {
	cols, err := rows.Columns()
	if err != nil {
		return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, "Read result columns", err)
	}
	outRows := make([]map[string]any, 0, min(maxRows, 64))
	dest := make([]any, len(cols))
	ptrs := make([]any, len(cols))
	for i := range dest {
		ptrs[i] = &dest[i]
	}
	count, truncated := 0, false
	for rows.Next() {
		count++
		if countCap > 0 && count > countCap {
			truncated = true
			break
		}
		if count > maxRows {
			truncated = true
			if countCap == 0 {
				break
			}
			continue
		}
		if err := rows.Scan(ptrs...); err != nil {
			return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, "Scan SQL row", err)
		}
		rm := make(map[string]any, len(cols))
		for i, col := range cols {
			rm[col] = normalizeSQLValue(dest[i])
		}
		outRows = append(outRows, rm)
	}
	if err := rows.Err(); err != nil {
		return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, "SQL row iteration failed", err)
	}
	rowCount := len(outRows)
	if countCap > 0 {
		rowCount = count
	}
	return QueryResult{Rows: outRows, RowCount: rowCount, Truncated: truncated, DriverSQL: driverSQL}, nil
}

func normalizeSQLValue(v any) any {
	switch val := v.(type) {
	case pgtype.Numeric:
		if f, err := val.Float64Value(); err == nil && f.Valid {
			return f.Float64
		}
		return val
	case [16]byte:
		return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", val[0:4], val[4:6], val[6:8], val[8:10], val[10:16])
	case []byte:
		return string(val)
	case time.Time:
		return val.UTC().Format(time.RFC3339Nano)
	default:
		return val
	}
}

func wrapQueryErr(ctx context.Context, err error, timeoutMs int, msg string) error {
	if ctx.Err() != nil {
		return berr.New(berr.CodeTimeout, fmt.Sprintf("Query execution exceeded timeout limit of %d ms", timeoutMs), map[string]any{"retry": true})
	}
	return berr.Internal(berr.CodeExecutionFailed, msg, err)
}
