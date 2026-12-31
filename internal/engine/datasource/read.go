package datasource

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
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
		boundedSQL, err := boundedTopLevelSQL(cleanSQL, "mysql", maxRows)
		if err != nil {
			return QueryResult{}, err
		}
		rows, err := db.QueryContext(qCtx, boundedSQL, driverArgs...)
		if err != nil {
			return QueryResult{}, wrapQueryErr(qCtx, err, timeoutMs, "Database query execution failed")
		}
		defer func() { _ = rows.Close() }()
		return collectSQLRows(rows, maxRows, boundedSQL)
	}
	if ent.driver == "postgresql" {
		return r.execPostgresReadOnly(qCtx, dsID, db, cleanSQL, driverArgs, timeoutMs, maxRows)
	}
	return r.execMySQLReadOnly(qCtx, dsID, db, cleanSQL, driverArgs, timeoutMs, maxRows)
}

func (r *Registry) execPostgresReadOnly(ctx context.Context, dsID string, db *sql.DB, cleanSQL string, driverArgs []any, timeoutMs, maxRows int) (QueryResult, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return QueryResult{}, openTxErr(ctx, err, timeoutMs, dsID)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, fmt.Sprintf(`SET LOCAL statement_timeout = %d`, timeoutMs)); err != nil {
		if ctx.Err() != nil {
			return QueryResult{}, wrapQueryErr(ctx, err, timeoutMs, "Set statement_timeout on read-only transaction")
		}
		return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, "Set statement_timeout on read-only transaction", err)
	}
	boundedSQL := fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_bounded LIMIT $%d", cleanSQL, len(driverArgs)+1)
	return collectTxRows(ctx, tx, dsID, boundedSQL, appendArg(driverArgs, maxRows+1), timeoutMs, maxRows)
}

func (r *Registry) execMySQLReadOnly(ctx context.Context, dsID string, db *sql.DB, cleanSQL string, driverArgs []any, timeoutMs, maxRows int) (QueryResult, error) {
	boundedSQL, err := boundedTopLevelSQL(cleanSQL, "mysql", maxRows)
	if err != nil {
		return QueryResult{}, err
	}
	conn, release, err := mysqlTimedConn(ctx, db, timeoutMs, dsID)
	if err != nil {
		return QueryResult{}, err
	}
	defer release()
	tx, err := conn.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return QueryResult{}, openTxErr(ctx, err, timeoutMs, dsID)
	}
	defer func() { _ = tx.Rollback() }()
	return collectTxRows(ctx, tx, dsID, boundedSQL, driverArgs, timeoutMs, maxRows)
}

// collectTxRows runs a bounded read inside tx, closes its rows and commits.
func collectTxRows(ctx context.Context, tx *sql.Tx, dsID, boundedSQL string, args []any, timeoutMs, maxRows int) (QueryResult, error) {
	rows, err := tx.QueryContext(ctx, boundedSQL, args...)
	if err != nil {
		return QueryResult{}, wrapQueryErr(ctx, err, timeoutMs, "Database query execution failed")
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

// mysqlTimedConn pins one pooled connection and sets the session
// max_execution_time on it. The session variable outlives the transaction, so
// release restores the server default before the connection goes back to the
// pool, and discards the connection when that restore fails; later EXPLAIN and
// schema calls must not inherit another request's limit. Servers without the
// variable (MariaDB) skip both statements.
func mysqlTimedConn(ctx context.Context, db *sql.DB, timeoutMs int, dsID string) (*sql.Conn, func(), error) {
	conn, err := db.Conn(ctx)
	if err != nil {
		return nil, nil, openTxErr(ctx, err, timeoutMs, dsID)
	}
	if _, err := conn.ExecContext(ctx, fmt.Sprintf(`SET SESSION max_execution_time = %d`, timeoutMs)); err != nil {
		return conn, func() { _ = conn.Close() }, nil
	}
	return conn, func() {
		resetCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		defer cancel()
		if _, err := conn.ExecContext(resetCtx, mysqlResetExecutionTimeSQL); err != nil {
			_ = conn.Raw(func(any) error { return driver.ErrBadConn })
		}
		_ = conn.Close()
	}, nil
}

const mysqlResetExecutionTimeSQL = "SET SESSION max_execution_time = DEFAULT"

func (r *Registry) execClickHouseReadOnly(ctx context.Context, dsID string, conn store.DatasourceConnection, fp, cleanSQL string, driverArgs []any, timeoutMs, maxRows int) (QueryResult, error) {
	db, err := r.getNetworkSQLDBWithFP(ctx, "clickhouse", dsID, conn, fp)
	if err != nil {
		return QueryResult{}, err
	}
	// ClickHouse has no MySQL-style transaction here, and the SQL is already
	// restricted to SELECT by the AST firewall.
	boundedSQL, err := boundedTopLevelSQL(cleanSQL, "clickhouse", maxRows)
	if err != nil {
		return QueryResult{}, err
	}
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
		return QueryResult{}, openTxErr(ctx, err, timeoutMs, dsID)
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
		return QueryResult{}, openTxErr(ctx, err, timeoutMs, dsID)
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

// boundedTopLevelSQL limits a SQL Server, Trino, MySQL-family or ClickHouse
// query to maxRows+1 rows at its own top level, which keeps ORDER BY and CTEs
// intact (a derived-table wrapper drops or rejects them). collectSQLRows still
// caps the rows read when the query keeps a limit that cannot be tightened.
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
		if errors.Is(err, context.Canceled) {
			return QueryResult{}, queryCanceledErr(err)
		}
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

// wrapQueryErr maps a driver error. When the query context ended, the cause is
// the context and not the database: a caller cancellation becomes
// queryCanceledErr (never a timeout, never a circuit failure), and an expired
// deadline becomes BASTION_TIMEOUT.
func wrapQueryErr(ctx context.Context, err error, timeoutMs int, msg string) error {
	if ctxErr := ctx.Err(); ctxErr != nil {
		if errors.Is(ctxErr, context.Canceled) {
			return queryCanceledErr(err)
		}
		return berr.New(berr.CodeTimeout, fmt.Sprintf("Query execution exceeded timeout limit of %d ms", timeoutMs), map[string]any{"retry": true})
	}
	return berr.Internal(berr.CodeExecutionFailed, msg, err)
}

// queryCanceledErr reports a call its caller canceled. It wraps
// context.Canceled so withCircuit can tell it apart from a datasource
// failure; the driver detail stays in the cause, off the wire.
func queryCanceledErr(cause error) error {
	return berr.Internal(berr.CodeExecutionFailed, "Query canceled by the caller", errors.Join(context.Canceled, cause))
}

// openTxErr maps a failure to check out a connection or open a transaction.
// Only a failure while the context is still live means the datasource is
// unavailable.
func openTxErr(ctx context.Context, err error, timeoutMs int, dsID string) error {
	if ctx.Err() != nil {
		return wrapQueryErr(ctx, err, timeoutMs, "")
	}
	return berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to open read-only transaction on datasource %q", dsID), err, map[string]any{"retry": true})
}
