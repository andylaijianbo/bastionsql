package datasource

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
	"github.com/bastionsql/bastionsql/internal/store"
)

// SchemaColumn describes a column returned by schema introspection.
type SchemaColumn struct {
	Name       string `json:"name"`
	DataType   string `json:"dataType"`
	Nullable   bool   `json:"nullable"`
	PrimaryKey bool   `json:"primaryKey"`
}

// SchemaTable describes a table or view returned by schema introspection.
type SchemaTable struct {
	Schema  string         `json:"schema"`
	Name    string         `json:"name"`
	Columns []SchemaColumn `json:"columns"`
}

// SchemaResult holds schema metadata for one datasource.
type SchemaResult struct {
	DatasourceID string        `json:"datasourceId"`
	Dialect      string        `json:"dialect"`
	Tables       []SchemaTable `json:"tables"`
}

// ConnectionTestResult captures health check latency and error information.
type ConnectionTestResult struct {
	OK        bool   `json:"ok"`
	LatencyMs int64  `json:"latencyMs"`
	Error     string `json:"error,omitempty"`
}

// TestConnection validates datasource configuration and checks live connectivity under NetGuard.
func (r *Registry) TestConnection(ctx context.Context, dsID string) ConnectionTestResult {
	start := time.Now()
	rec, connCfg, err := r.store.GetDatasource(ctx, dsID)
	if err != nil {
		return ConnectionTestResult{OK: false, LatencyMs: time.Since(start).Milliseconds(), Error: err.Error()}
	}
	if rec == nil || connCfg == nil {
		return ConnectionTestResult{OK: false, LatencyMs: time.Since(start).Milliseconds(), Error: "datasource not found"}
	}

	tCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	dialect := strings.ToLower(strings.TrimSpace(rec.Dialect))
	switch {
	case dialect == "http" || dialect == "http_upstream":
		target := strings.TrimSpace(connCfg.ConnectionString)
		if target == "" {
			return ConnectionTestResult{OK: false, LatencyMs: time.Since(start).Milliseconds(), Error: "missing http base url"}
		}
		req, reqErr := http.NewRequestWithContext(tCtx, http.MethodHead, target, nil)
		if reqErr != nil {
			return ConnectionTestResult{OK: false, LatencyMs: time.Since(start).Milliseconds(), Error: reqErr.Error()}
		}
		client := &http.Client{
			Timeout: 5 * time.Second,
			Transport: &http.Transport{
				DialContext: r.netGuard.DialContext,
			},
		}
		resp, doErr := client.Do(req)
		if doErr != nil {
			return ConnectionTestResult{OK: false, LatencyMs: time.Since(start).Milliseconds(), Error: doErr.Error()}
		}
		_ = resp.Body.Close()
		return ConnectionTestResult{OK: true, LatencyMs: time.Since(start).Milliseconds()}
	default:
		norm := sqlast.NormalizeDialect(dialect)
		switch norm {
		case "postgresql":
			pool, pErr := r.getPGPool(tCtx, dsID, *connCfg)
			if pErr != nil {
				return ConnectionTestResult{OK: false, LatencyMs: time.Since(start).Milliseconds(), Error: pErr.Error()}
			}
			if err := pool.Ping(tCtx); err != nil {
				return ConnectionTestResult{OK: false, LatencyMs: time.Since(start).Milliseconds(), Error: err.Error()}
			}
			return ConnectionTestResult{OK: true, LatencyMs: time.Since(start).Milliseconds()}
		case "mysql":
			db, mErr := r.getMySQLDB(dsID, *connCfg)
			if mErr != nil {
				return ConnectionTestResult{OK: false, LatencyMs: time.Since(start).Milliseconds(), Error: mErr.Error()}
			}
			if err := db.PingContext(tCtx); err != nil {
				return ConnectionTestResult{OK: false, LatencyMs: time.Since(start).Milliseconds(), Error: err.Error()}
			}
			return ConnectionTestResult{OK: true, LatencyMs: time.Since(start).Milliseconds()}
		case "sqlite":
			db, sErr := r.getOrOpenSQLite(dsID, *connCfg)
			if sErr != nil {
				return ConnectionTestResult{OK: false, LatencyMs: time.Since(start).Milliseconds(), Error: sErr.Error()}
			}
			if err := db.PingContext(tCtx); err != nil {
				return ConnectionTestResult{OK: false, LatencyMs: time.Since(start).Milliseconds(), Error: err.Error()}
			}
			return ConnectionTestResult{OK: true, LatencyMs: time.Since(start).Milliseconds()}
		default:
			return ConnectionTestResult{OK: false, LatencyMs: time.Since(start).Milliseconds(), Error: fmt.Sprintf("unsupported dialect %q", rec.Dialect)}
		}
	}
}

// IntrospectSchema discovers user tables and columns for PostgreSQL, MySQL, and SQLite datasources.
func (r *Registry) IntrospectSchema(ctx context.Context, dsID string) (SchemaResult, error) {
	rec, connCfg, err := r.store.GetDatasource(ctx, dsID)
	if err != nil {
		return SchemaResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Load datasource %q: %v", dsID, err))
	}
	if rec == nil || connCfg == nil {
		return SchemaResult{}, berr.New(berr.CodeNotFound, fmt.Sprintf("Data source %q not found", dsID))
	}

	norm := sqlast.NormalizeDialect(rec.Dialect)
	qCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()

	switch norm {
	case "postgresql":
		return r.introspectPG(qCtx, dsID, *connCfg)
	case "mysql":
		return r.introspectMySQL(qCtx, dsID, *connCfg)
	case "sqlite":
		return r.introspectSQLite(qCtx, dsID, *connCfg)
	default:
		return SchemaResult{DatasourceID: dsID, Dialect: rec.Dialect, Tables: []SchemaTable{}}, nil
	}
}

func (r *Registry) introspectPG(ctx context.Context, dsID string, conn store.DatasourceConnection) (SchemaResult, error) {
	pool, err := r.getPGPool(ctx, dsID, conn)
	if err != nil {
		return SchemaResult{}, err
	}
	rows, err := pool.Query(ctx, `
		SELECT
			c.table_schema,
			c.table_name,
			c.column_name,
			c.data_type,
			(c.is_nullable = 'YES') AS nullable,
			EXISTS (
				SELECT 1
				FROM information_schema.table_constraints tc
				JOIN information_schema.key_column_usage kcu
				  ON tc.constraint_name = kcu.constraint_name
				 AND tc.table_schema = kcu.table_schema
				 AND tc.table_name = kcu.table_name
				WHERE tc.constraint_type = 'PRIMARY KEY'
				  AND kcu.table_schema = c.table_schema
				  AND kcu.table_name = c.table_name
				  AND kcu.column_name = c.column_name
			) AS primary_key
		FROM information_schema.columns c
		WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema')
		ORDER BY c.table_schema, c.table_name, c.ordinal_position
	`)
	if err != nil {
		return SchemaResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("PostgreSQL schema introspection failed: %v", err))
	}
	defer rows.Close()

	grouped := map[string]*SchemaTable{}
	var order []string
	for rows.Next() {
		var schema, table, col, dtype string
		var nullable, pk bool
		if err := rows.Scan(&schema, &table, &col, &dtype, &nullable, &pk); err != nil {
			return SchemaResult{}, err
		}
		key := schema + "." + table
		tbl, ok := grouped[key]
		if !ok {
			tbl = &SchemaTable{Schema: schema, Name: table}
			grouped[key] = tbl
			order = append(order, key)
		}
		tbl.Columns = append(tbl.Columns, SchemaColumn{
			Name:       col,
			DataType:   dtype,
			Nullable:   nullable,
			PrimaryKey: pk,
		})
	}
	if err := rows.Err(); err != nil {
		return SchemaResult{}, err
	}

	tables := make([]SchemaTable, 0, len(order))
	for _, k := range order {
		tables = append(tables, *grouped[k])
	}
	return SchemaResult{DatasourceID: dsID, Dialect: "postgres", Tables: tables}, nil
}

func (r *Registry) introspectMySQL(ctx context.Context, dsID string, conn store.DatasourceConnection) (SchemaResult, error) {
	db, err := r.getMySQLDB(dsID, conn)
	if err != nil {
		return SchemaResult{}, err
	}
	rows, err := db.QueryContext(ctx, `
		SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_KEY
		FROM information_schema.columns
		WHERE TABLE_SCHEMA = DATABASE()
		ORDER BY TABLE_NAME, ORDINAL_POSITION
	`)
	if err != nil {
		return SchemaResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("MySQL schema introspection failed: %v", err))
	}
	defer func() { _ = rows.Close() }()

	grouped := map[string]*SchemaTable{}
	var order []string
	for rows.Next() {
		var schema, table, col, dtype, nullableStr, colKey string
		if err := rows.Scan(&schema, &table, &col, &dtype, &nullableStr, &colKey); err != nil {
			return SchemaResult{}, err
		}
		key := schema + "." + table
		tbl, ok := grouped[key]
		if !ok {
			tbl = &SchemaTable{Schema: schema, Name: table}
			grouped[key] = tbl
			order = append(order, key)
		}
		tbl.Columns = append(tbl.Columns, SchemaColumn{
			Name:       col,
			DataType:   dtype,
			Nullable:   strings.EqualFold(nullableStr, "YES"),
			PrimaryKey: strings.EqualFold(colKey, "PRI"),
		})
	}
	if err := rows.Err(); err != nil {
		return SchemaResult{}, err
	}

	tables := make([]SchemaTable, 0, len(order))
	for _, k := range order {
		tables = append(tables, *grouped[k])
	}
	return SchemaResult{DatasourceID: dsID, Dialect: "mysql", Tables: tables}, nil
}

func (r *Registry) getOrOpenSQLite(dsID string, conn store.DatasourceConnection) (*sql.DB, error) {
	r.mu.Lock()
	db := r.sqliteDBs[dsID]
	r.mu.Unlock()
	if db != nil {
		return db, nil
	}
	dsn := conn.RawPath
	if dsn == "" {
		dsn = conn.Database
	}
	if dsn == "" {
		dsn = conn.ConnectionString
	}
	if dsn == "" {
		return nil, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("SQLite datasource %q has no path or registered handle", dsID))
	}
	opened, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Open SQLite datasource %q: %v", dsID, err))
	}
	r.mu.Lock()
	if r.sqliteDBs[dsID] == nil {
		r.sqliteDBs[dsID] = opened
	} else {
		_ = opened.Close()
		opened = r.sqliteDBs[dsID]
	}
	r.mu.Unlock()
	return opened, nil
}

func (r *Registry) introspectSQLite(ctx context.Context, dsID string, conn store.DatasourceConnection) (SchemaResult, error) {
	db, err := r.getOrOpenSQLite(dsID, conn)
	if err != nil {
		return SchemaResult{}, err
	}

	tblRows, err := db.QueryContext(ctx, `
		SELECT name FROM sqlite_master
		WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
		ORDER BY name ASC
	`)
	if err != nil {
		return SchemaResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("SQLite schema introspection failed: %v", err))
	}
	var names []string
	for tblRows.Next() {
		var name string
		if err := tblRows.Scan(&name); err != nil {
			_ = tblRows.Close()
			return SchemaResult{}, err
		}
		names = append(names, name)
	}
	_ = tblRows.Close()
	if err := tblRows.Err(); err != nil {
		return SchemaResult{}, err
	}
	sort.Strings(names)

	tables := make([]SchemaTable, 0, len(names))
	for _, name := range names {
		escaped := strings.ReplaceAll(name, `"`, `""`)
		colRows, err := db.QueryContext(ctx, fmt.Sprintf(`PRAGMA table_info("%s")`, escaped))
		if err != nil {
			return SchemaResult{}, err
		}
		var cols []SchemaColumn
		for colRows.Next() {
			var cid, notnull, pk int
			var cname, ctype string
			var dflt sql.NullString
			if err := colRows.Scan(&cid, &cname, &ctype, &notnull, &dflt, &pk); err != nil {
				_ = colRows.Close()
				return SchemaResult{}, err
			}
			cols = append(cols, SchemaColumn{
				Name:       cname,
				DataType:   ctype,
				Nullable:   notnull == 0,
				PrimaryKey: pk > 0,
			})
		}
		_ = colRows.Close()
		tables = append(tables, SchemaTable{
			Schema:  "main",
			Name:    name,
			Columns: cols,
		})
	}

	return SchemaResult{DatasourceID: dsID, Dialect: "sqlite", Tables: tables}, nil
}
