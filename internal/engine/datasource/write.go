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

	"github.com/bastionsql/bastionsql/internal/contract"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
)

var (
	whereWordRe      = regexp.MustCompile(`(?i)\bWHERE\b`)
	whereTautologyRe = regexp.MustCompile(`(?i)\bWHERE\s+(1\s*=\s*1|TRUE)\s*(;|$)`)
	returningWordRe  = regexp.MustCompile(`(?i)\bRETURNING\b`)
)

type WriteResult struct {
	Rows      []map[string]any `json:"rows"`
	RowCount  int              `json:"rowCount"`
	Truncated bool             `json:"truncated"`
	DriverSQL string           `json:"driverSql,omitempty"`
}

func (r *Registry) EstimateWriteRows(ctx context.Context, dsID, driverSQL string, driverArgs []any, timeoutMs int) (int, error) {
	dialect, connCfg, fp, cleanSQL, timeoutMs, err := r.prepareSQL(ctx, dsID, driverSQL, timeoutMs, false)
	if err != nil {
		return 0, err
	}
	if dialect == "sqlite" {
		if whereWordRe.MatchString(cleanSQL) && !whereTautologyRe.MatchString(strings.TrimSpace(cleanSQL)) {
			return 1, nil
		}
		return 10, nil
	}
	qCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	db, err := r.getNetworkSQLDBWithFP(qCtx, dialect, dsID, *connCfg, fp)
	if err != nil {
		return 0, err
	}
	if dialect == "postgresql" {
		tx, err := db.BeginTx(qCtx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return 0, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Open PG EXPLAIN tx: %v", err), map[string]any{"retry": true})
		}
		defer func() { _ = tx.Rollback() }()
		_, _ = tx.ExecContext(qCtx, fmt.Sprintf(`SET LOCAL statement_timeout = %d`, timeoutMs))
		var rawPlan string
		if err := tx.QueryRowContext(qCtx, "EXPLAIN (FORMAT JSON) "+cleanSQL, driverArgs...).Scan(&rawPlan); err != nil {
			return 0, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("PG EXPLAIN failed: %v", err))
		}
		_ = tx.Commit()
		return extractPGPlanRows(rawPlan), nil
	}
	var rawPlan string
	if err := db.QueryRowContext(qCtx, "EXPLAIN FORMAT=JSON "+cleanSQL, driverArgs...).Scan(&rawPlan); err != nil {
		return 0, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("MySQL EXPLAIN failed: %v", err))
	}
	return extractMySQLRows(rawPlan), nil
}

// ExecuteWrite runs a write inside a transaction. maxAffectedRows is the
// approved upper bound for rows the statement may change; a statement that
// affects more is rolled back before commit. A non-positive bound disables the
// check for internal callers that do not go through approval.
func (r *Registry) ExecuteWrite(ctx context.Context, dsID, driverSQL string, driverArgs []any, timeoutMs, maxRows, maxAffectedRows int) (WriteResult, error) {
	if maxRows <= 0 {
		maxRows = contract.DefaultMaxRows
	}
	if err := r.cb.Allow(dsID); err != nil {
		return WriteResult{}, err
	}
	cbHandled := false
	defer func() {
		if !cbHandled {
			r.cb.ReleaseProbe(dsID)
		}
	}()
	res, err := r.executeWriteInner(ctx, dsID, driverSQL, driverArgs, timeoutMs, maxRows, maxAffectedRows)
	cbHandled = r.recordCircuitOutcome(dsID, err)
	return res, err
}

func (r *Registry) executeWriteInner(ctx context.Context, dsID, driverSQL string, driverArgs []any, timeoutMs, maxRows, maxAffectedRows int) (WriteResult, error) {
	dialect, connCfg, fp, cleanSQL, timeoutMs, err := r.prepareSQL(ctx, dsID, driverSQL, timeoutMs, true)
	if err != nil {
		return WriteResult{}, err
	}
	qCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()

	var db *sql.DB
	if dialect == "sqlite" {
		entry, sErr := r.getSQLiteEntry(dsID, *connCfg)
		if sErr != nil {
			return WriteResult{}, sErr
		}
		if entry.roDB == nil {
			entry.mu.Lock()
			defer entry.mu.Unlock()
			entry.releaseROConnLocked()
		}
		db = entry.db
	} else if db, err = r.getNetworkSQLDBWithFP(qCtx, dialect, dsID, *connCfg, fp); err != nil {
		return WriteResult{}, err
	}

	tx, err := db.BeginTx(qCtx, nil)
	if err != nil {
		return WriteResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Open write tx: %v", err), map[string]any{"retry": true})
	}
	defer func() { _ = tx.Rollback() }()
	if dialect == "postgresql" {
		if _, err := tx.ExecContext(qCtx, fmt.Sprintf(`SET LOCAL statement_timeout = %d`, timeoutMs)); err != nil {
			return WriteResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Set write statement_timeout: %v", err))
		}
	} else if dialect == "mysql" {
		_, _ = tx.ExecContext(qCtx, fmt.Sprintf(`SET SESSION max_execution_time = %d`, timeoutMs))
	}

	var outRows []map[string]any
	var rowCount int
	var truncated bool
	if dialect != "mysql" && returningWordRe.MatchString(cleanSQL) {
		rows, err := tx.QueryContext(qCtx, cleanSQL, driverArgs...)
		if err != nil {
			return WriteResult{}, wrapQueryErr(qCtx, err, timeoutMs, "Write query failed")
		}
		res, colErr := collectRows(rows, maxRows, maxAffectedRows, cleanSQL)
		_ = rows.Close()
		if colErr != nil {
			return WriteResult{}, colErr
		}
		outRows, rowCount, truncated = res.Rows, res.RowCount, res.Truncated
	} else {
		res, err := tx.ExecContext(qCtx, cleanSQL, driverArgs...)
		if err != nil {
			return WriteResult{}, wrapQueryErr(qCtx, err, timeoutMs, "Write execution failed")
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
		return WriteResult{}, berr.New(berr.CodeWriteApprovalRequired, fmt.Sprintf(
			"Write affected %s row(s), exceeding the approved limit of %d; transaction rolled back",
			affected, maxAffectedRows), map[string]any{"affectedRows": rowCount, "maxAffectedRows": maxAffectedRows})
	}
	if err := tx.Commit(); err != nil {
		return WriteResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Commit write tx: %v", err)).WithCause(err)
	}
	if outRows == nil {
		outRows = []map[string]any{}
	}
	return WriteResult{Rows: outRows, RowCount: rowCount, Truncated: truncated, DriverSQL: cleanSQL}, nil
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
