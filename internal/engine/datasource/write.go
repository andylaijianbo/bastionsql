package datasource

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
)

var (
	whereWordRe      = regexp.MustCompile(`(?i)\bWHERE\b`)
	whereTautologyRe = regexp.MustCompile(`(?i)\bWHERE\s+(1\s*=\s*1|TRUE)\s*(;|$)`)
)

func supportsWrite(driver string) bool {
	switch driver {
	case "postgresql", "mysql", "sqlite":
		return true
	}
	return false
}

func (r *Registry) EstimateWriteRows(ctx context.Context, dsID, driverSQL string, driverArgs []any, timeoutMs int) (int, error) {
	ent, cleanSQL, err := r.prepareSQL(ctx, dsID, driverSQL, false)
	if err != nil {
		return 0, err
	}
	if !supportsWrite(ent.driver) {
		return 0, berr.New(berr.CodeSQLRejected, fmt.Sprintf("Write execution is not supported for %s datasources", ent.driver))
	}
	if ent.driver == "sqlite" {
		if whereWordRe.MatchString(cleanSQL) && !whereTautologyRe.MatchString(strings.TrimSpace(cleanSQL)) {
			return 1, nil
		}
		return 10, nil
	}
	timeoutMs = contract.EffectiveTimeoutMs(timeoutMs)
	qCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	db, err := r.getNetworkSQLDBWithFP(qCtx, ent.driver, dsID, *ent.conn, ent.fp)
	if err != nil {
		return 0, err
	}
	if ent.driver == "postgresql" {
		tx, err := db.BeginTx(qCtx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return 0, berr.Internal(berr.CodeDatasourceUnavailable, "Open PostgreSQL EXPLAIN transaction", err, map[string]any{"retry": true})
		}
		defer func() { _ = tx.Rollback() }()
		_, _ = tx.ExecContext(qCtx, fmt.Sprintf(`SET LOCAL statement_timeout = %d`, timeoutMs))
		var rawPlan string
		if err := tx.QueryRowContext(qCtx, "EXPLAIN (FORMAT JSON) "+cleanSQL, driverArgs...).Scan(&rawPlan); err != nil {
			return 0, berr.Internal(berr.CodeExecutionFailed, "PostgreSQL EXPLAIN failed", err)
		}
		_ = tx.Commit()
		return extractPGPlanRows(rawPlan), nil
	}
	var rawPlan string
	if err := db.QueryRowContext(qCtx, "EXPLAIN FORMAT=JSON "+cleanSQL, driverArgs...).Scan(&rawPlan); err != nil {
		return 0, berr.Internal(berr.CodeExecutionFailed, "MySQL EXPLAIN failed", err)
	}
	return extractMySQLRows(rawPlan), nil
}

// ExecuteWrite runs a write inside a transaction. maxAffectedRows is the
// approved upper bound for rows the statement may change; a statement that
// affects more is rolled back before commit. A non-positive bound disables the
// check for internal callers that do not go through approval.
func (r *Registry) ExecuteWrite(ctx context.Context, dsID, driverSQL string, driverArgs []any, timeoutMs, maxRows, maxAffectedRows int) (res QueryResult, err error) {
	ctx, finish := r.startCallSpan(ctx, dsID, "write")
	defer func() { finish(res, err) }()
	return r.withCircuit(dsID, func() (QueryResult, error) {
		return r.executeWriteInner(ctx, dsID, driverSQL, driverArgs, contract.EffectiveTimeoutMs(timeoutMs), contract.EffectiveMaxRows(maxRows), maxAffectedRows)
	})
}

func (r *Registry) executeWriteInner(ctx context.Context, dsID, driverSQL string, driverArgs []any, timeoutMs, maxRows, maxAffectedRows int) (QueryResult, error) {
	ent, cleanSQL, err := r.prepareSQL(ctx, dsID, driverSQL, true)
	if err != nil {
		return QueryResult{}, err
	}
	if !supportsWrite(ent.driver) {
		return QueryResult{}, berr.New(berr.CodeSQLRejected, fmt.Sprintf("Write execution is not supported for %s datasources", ent.driver))
	}
	qCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()

	var db *sql.DB
	if ent.driver == "sqlite" {
		entry, sErr := r.getSQLiteEntry(dsID, *ent.conn)
		if sErr != nil {
			return QueryResult{}, sErr
		}
		if entry.roDB == nil {
			entry.mu.Lock()
			defer entry.mu.Unlock()
			entry.releaseROConnLocked()
		}
		db = entry.db
	} else if db, err = r.getNetworkSQLDBWithFP(qCtx, ent.driver, dsID, *ent.conn, ent.fp); err != nil {
		return QueryResult{}, err
	}

	var tx *sql.Tx
	if ent.driver == "mysql" {
		conn, release, cErr := mysqlTimedConn(qCtx, db, timeoutMs, dsID)
		if cErr != nil {
			return QueryResult{}, cErr
		}
		defer release()
		tx, err = conn.BeginTx(qCtx, nil)
	} else {
		tx, err = db.BeginTx(qCtx, nil)
	}
	if err != nil {
		return QueryResult{}, berr.Internal(berr.CodeDatasourceUnavailable, "Open write transaction", err, map[string]any{"retry": true})
	}
	defer func() { _ = tx.Rollback() }()
	if ent.driver == "postgresql" {
		if _, err := tx.ExecContext(qCtx, fmt.Sprintf(`SET LOCAL statement_timeout = %d`, timeoutMs)); err != nil {
			return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, "Set write statement_timeout", err)
		}
	}

	var outRows []map[string]any
	var rowCount int
	var truncated bool
	if ent.driver != "mysql" && sqlast.HasReturningClause(cleanSQL, ent.dialect) {
		rows, err := tx.QueryContext(qCtx, cleanSQL, driverArgs...)
		if err != nil {
			return QueryResult{}, wrapQueryErr(qCtx, err, timeoutMs, "Write query failed")
		}
		res, colErr := collectRows(rows, maxRows, maxAffectedRows, cleanSQL)
		_ = rows.Close()
		if colErr != nil {
			return QueryResult{}, colErr
		}
		outRows, rowCount, truncated = res.Rows, res.RowCount, res.Truncated
	} else {
		res, err := tx.ExecContext(qCtx, cleanSQL, driverArgs...)
		if err != nil {
			return QueryResult{}, wrapQueryErr(qCtx, err, timeoutMs, "Write execution failed")
		}
		n, _ := res.RowsAffected()
		rowCount = int(n)
	}
	// The approval ticket bounds the estimated row count; the statement must
	// also honor that bound for the rows it actually changes. Check before
	// commit so an oversized write leaves no trace.
	if maxAffectedRows > 0 && rowCount > maxAffectedRows {
		affected := fmt.Sprintf("%d", rowCount)
		if truncated {
			affected = fmt.Sprintf("at least %d", rowCount)
		}
		return QueryResult{}, berr.New(berr.CodeWriteApprovalRequired, fmt.Sprintf(
			"Write affected %s row(s), exceeding the approved limit of %d; transaction rolled back",
			affected, maxAffectedRows), map[string]any{"affectedRows": rowCount, "maxAffectedRows": maxAffectedRows})
	}
	if err := tx.Commit(); err != nil {
		return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, "Commit write transaction", err)
	}
	if outRows == nil {
		outRows = []map[string]any{}
	}
	return QueryResult{Rows: outRows, RowCount: rowCount, Truncated: truncated, DriverSQL: cleanSQL}, nil
}

func extractPGPlanRows(raw string) int {
	var parsed []map[string]any
	if json.Unmarshal([]byte(raw), &parsed) == nil && len(parsed) > 0 {
		if plan, _ := parsed[0]["Plan"].(map[string]any); plan != nil {
			if n := walkExplainNum(plan, false); n > 0 {
				return n
			}
		}
	}
	return 1
}

func extractMySQLRows(raw string) int {
	var parsed any
	if json.Unmarshal([]byte(raw), &parsed) == nil {
		if n := walkExplainNum(parsed, true); n >= 0 {
			return n
		}
	}
	return 1
}

func walkExplainNum(v any, mysqlMode bool) int {
	switch node := v.(type) {
	case map[string]any:
		best := 0
		if !mysqlMode {
			if f, ok := node["Plan Rows"].(float64); ok && f > 0 {
				best = int(math.Round(f))
			}
		} else if tbl, ok := node["table"].(map[string]any); ok {
			for _, k := range []string{"rows_examined_per_scan", "rows_produced_per_join", "rows"} {
				if f, ok := tbl[k].(float64); ok && f >= 0 {
					best = int(math.Round(f))
					break
				}
			}
		}
		for _, child := range node {
			best = max(best, walkExplainNum(child, mysqlMode))
		}
		return best
	case []any:
		sum := 0
		for _, it := range node {
			sum += walkExplainNum(it, mysqlMode)
		}
		return sum
	}
	return 0
}
