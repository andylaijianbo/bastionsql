package datasource

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/store"
)

type SchemaColumn struct {
	Name       string `json:"name"`
	DataType   string `json:"dataType"`
	Nullable   bool   `json:"nullable"`
	PrimaryKey bool   `json:"primaryKey"`
}
type SchemaTable struct {
	Schema  string         `json:"schema"`
	Name    string         `json:"name"`
	Columns []SchemaColumn `json:"columns"`
}
type SchemaResult struct {
	DatasourceID string        `json:"datasourceId"`
	Dialect      string        `json:"dialect"`
	Tables       []SchemaTable `json:"tables"`
}
type ConnectionTestResult struct {
	OK        bool   `json:"ok"`
	LatencyMs int64  `json:"latencyMs"`
	Error     string `json:"error,omitempty"`
}

func (r *Registry) TestConnection(ctx context.Context, dsID string) (res ConnectionTestResult) {
	start := time.Now()
	defer func() {
		if res.OK && r.cb != nil {
			r.cb.Reset(dsID)
		}
	}()
	fail := func(err error) ConnectionTestResult {
		msg := err.Error()
		if be, ok := berr.AsBastionError(err); ok && be.Cause != nil {
			// TestConnection is a control-plane diagnostic for datasource
			// authors, so it still reports the cause that structured API
			// responses keep off the wire.
			msg = be.Message + ": " + be.Cause.Error()
		}
		return ConnectionTestResult{OK: false, LatencyMs: time.Since(start).Milliseconds(), Error: msg}
	}
	rec, connCfg, err := r.store.GetDatasource(ctx, dsID)
	if err != nil {
		return fail(err)
	}
	if rec == nil || connCfg == nil {
		return fail(errors.New("datasource not found"))
	}
	tCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	d := strings.ToLower(strings.TrimSpace(rec.Dialect))
	driver := driverKind(d)
	if driver == "http" {
		target := strings.TrimSpace(connCfg.ConnectionString)
		if target == "" {
			return fail(errors.New("missing http base url"))
		}
		req, err := http.NewRequestWithContext(tCtx, http.MethodHead, target, nil)
		if err != nil {
			return fail(err)
		}
		resp, err := (&http.Client{Timeout: 5 * time.Second, Transport: r.httpTrans, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}).Do(req)
		if err != nil {
			return fail(err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode >= 400 {
			return fail(fmt.Errorf("upstream returned HTTP %d", resp.StatusCode))
		}
		return ConnectionTestResult{OK: true, LatencyMs: time.Since(start).Milliseconds()}
	}
	if driver == "sqlite" {
		entry, err := r.getSQLiteEntry(dsID, *connCfg)
		if err != nil {
			return fail(err)
		}
		entry.mu.Lock()
		defer entry.mu.Unlock()
		if entry.roConn != nil {
			if err := entry.roConn.PingContext(tCtx); err != nil {
				return fail(err)
			}
		} else if err := entry.db.PingContext(tCtx); err != nil {
			return fail(err)
		}
		return ConnectionTestResult{OK: true, LatencyMs: time.Since(start).Milliseconds()}
	}
	db, err := r.getNetworkSQLDB(tCtx, driver, dsID, *connCfg)
	if err != nil {
		return fail(err)
	}
	if err := db.PingContext(tCtx); err != nil {
		return fail(err)
	}
	return ConnectionTestResult{OK: true, LatencyMs: time.Since(start).Milliseconds()}
}

func (r *Registry) IntrospectSchema(ctx context.Context, dsID string) (SchemaResult, error) {
	ent, err := r.loadDatasourceEntry(ctx, dsID)
	if err != nil {
		return SchemaResult{}, err
	}
	dialect := ent.dialect
	qCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	switch ent.driver {
	case "sqlite":
		return r.introspectSQLite(qCtx, dsID, *ent.conn)
	case "clickhouse":
		return r.introspectClickHouse(qCtx, dsID, ent)
	case "trino":
		return r.introspectTrino(qCtx, dsID, ent)
	case "sqlserver":
		return r.introspectSQLServer(qCtx, dsID, ent)
	case "oracle":
		return r.introspectOracle(qCtx, dsID, ent)
	}
	if ent.driver != "postgresql" && ent.driver != "mysql" && ent.driver != "starrocks" {
		return SchemaResult{DatasourceID: dsID, Dialect: dialect, Tables: []SchemaTable{}}, nil
	}
	db, err := r.getNetworkSQLDBWithFP(qCtx, ent.driver, dsID, *ent.conn, ent.fp)
	if err != nil {
		return SchemaResult{}, err
	}
	q, outDialect := `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, (IS_NULLABLE = 'YES'), (COLUMN_KEY = 'PRI') FROM information_schema.columns WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION`, "mysql"
	if ent.driver == "postgresql" {
		q, outDialect = `SELECT n.nspname, c.relname, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), NOT a.attnotnull, COALESCE(i.indisprimary, false)
			FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
			LEFT JOIN pg_catalog.pg_index i ON i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)
			WHERE c.relkind IN ('r','p','v','m') AND a.attnum > 0 AND NOT a.attisdropped AND n.nspname NOT IN ('pg_catalog','information_schema') ORDER BY n.nspname, c.relname, a.attnum`, "postgres"
	}
	rows, err := db.QueryContext(qCtx, q)
	if err != nil {
		return SchemaResult{}, berr.Internal(berr.CodeExecutionFailed, fmt.Sprintf("%s schema introspection failed", outDialect), err)
	}
	defer func() { _ = rows.Close() }()
	grouped, order := map[string]*SchemaTable{}, []string(nil)
	for rows.Next() {
		var schema, table, col, dtype string
		var nullable, pk bool
		if err := rows.Scan(&schema, &table, &col, &dtype, &nullable, &pk); err != nil {
			return SchemaResult{}, err
		}
		key := schema + "." + table
		if grouped[key] == nil {
			grouped[key], order = &SchemaTable{Schema: schema, Name: table}, append(order, key)
		}
		grouped[key].Columns = append(grouped[key].Columns, SchemaColumn{Name: col, DataType: dtype, Nullable: nullable, PrimaryKey: pk})
	}
	if err := rows.Err(); err != nil {
		return SchemaResult{}, err
	}
	tables := make([]SchemaTable, len(order))
	for i, k := range order {
		tables[i] = *grouped[k]
	}
	return SchemaResult{DatasourceID: dsID, Dialect: outDialect, Tables: tables}, nil
}

func (r *Registry) introspectSQLite(ctx context.Context, dsID string, conn store.DatasourceConnection) (SchemaResult, error) {
	entry, err := r.getSQLiteEntry(dsID, conn)
	if err != nil {
		return SchemaResult{}, err
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	query := entry.db.QueryContext
	if entry.roConn != nil {
		query = entry.roConn.QueryContext
	}
	tblRows, err := query(ctx, `SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`)
	if err != nil {
		return SchemaResult{}, berr.Internal(berr.CodeExecutionFailed, "SQLite schema introspection failed", err)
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
		colRows, err := query(ctx, fmt.Sprintf(`PRAGMA table_info("%s")`, strings.ReplaceAll(name, `"`, `""`)))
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
			cols = append(cols, SchemaColumn{Name: cname, DataType: ctype, Nullable: notnull == 0, PrimaryKey: pk > 0})
		}
		_ = colRows.Close()
		tables = append(tables, SchemaTable{Schema: "main", Name: name, Columns: cols})
	}
	return SchemaResult{DatasourceID: dsID, Dialect: "sqlite", Tables: tables}, nil
}

func (r *Registry) introspectClickHouse(ctx context.Context, dsID string, ent dsCacheEntry) (SchemaResult, error) {
	db, err := r.getNetworkSQLDBWithFP(ctx, ent.driver, dsID, *ent.conn, ent.fp)
	if err != nil {
		return SchemaResult{}, err
	}
	rows, err := db.QueryContext(ctx, "SELECT database, `table`, name, type, is_in_primary_key FROM system.columns WHERE database = currentDatabase() ORDER BY `table`, position")
	if err != nil {
		return SchemaResult{}, berr.Internal(berr.CodeExecutionFailed, "ClickHouse schema introspection failed", err)
	}
	defer func() { _ = rows.Close() }()
	grouped, order := map[string]*SchemaTable{}, []string(nil)
	for rows.Next() {
		var schema, table, col, dtype string
		var pkVal any
		if err := rows.Scan(&schema, &table, &col, &dtype, &pkVal); err != nil {
			return SchemaResult{}, err
		}
		key := schema + "." + table
		if grouped[key] == nil {
			grouped[key], order = &SchemaTable{Schema: schema, Name: table}, append(order, key)
		}
		grouped[key].Columns = append(grouped[key].Columns, SchemaColumn{
			Name: col, DataType: dtype, Nullable: strings.Contains(strings.ToLower(dtype), "nullable("), PrimaryKey: truthy(pkVal),
		})
	}
	if err := rows.Err(); err != nil {
		return SchemaResult{}, err
	}
	tables := make([]SchemaTable, len(order))
	for i, k := range order {
		tables[i] = *grouped[k]
	}
	return SchemaResult{DatasourceID: dsID, Dialect: "clickhouse", Tables: tables}, nil
}

func (r *Registry) introspectTrino(ctx context.Context, dsID string, ent dsCacheEntry) (SchemaResult, error) {
	db, err := r.getNetworkSQLDBWithFP(ctx, ent.driver, dsID, *ent.conn, ent.fp)
	if err != nil {
		return SchemaResult{}, err
	}
	rows, err := db.QueryContext(ctx, `SELECT table_schema, table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema NOT IN ('information_schema', 'pg_catalog') ORDER BY table_schema, table_name, ordinal_position`)
	if err != nil {
		return SchemaResult{}, berr.Internal(berr.CodeExecutionFailed, "Trino schema introspection failed", err)
	}
	defer func() { _ = rows.Close() }()
	grouped, order := map[string]*SchemaTable{}, []string(nil)
	for rows.Next() {
		var schema, table, col, dtype, nullable string
		if err := rows.Scan(&schema, &table, &col, &dtype, &nullable); err != nil {
			return SchemaResult{}, err
		}
		key := schema + "." + table
		if grouped[key] == nil {
			grouped[key], order = &SchemaTable{Schema: schema, Name: table}, append(order, key)
		}
		grouped[key].Columns = append(grouped[key].Columns, SchemaColumn{
			Name: col, DataType: dtype, Nullable: strings.EqualFold(nullable, "YES"),
		})
	}
	if err := rows.Err(); err != nil {
		return SchemaResult{}, err
	}
	tables := make([]SchemaTable, len(order))
	for i, k := range order {
		tables[i] = *grouped[k]
	}
	return SchemaResult{DatasourceID: dsID, Dialect: "trino", Tables: tables}, nil
}

func truthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case int:
		return x != 0
	case int8:
		return x != 0
	case int16:
		return x != 0
	case int32:
		return x != 0
	case int64:
		return x != 0
	case uint:
		return x != 0
	case uint8:
		return x != 0
	case uint16:
		return x != 0
	case uint32:
		return x != 0
	case uint64:
		return x != 0
	case []byte:
		return len(x) > 0 && x[0] != '0' && x[0] != 0
	case string:
		return x != "" && x != "0" && !strings.EqualFold(x, "false")
	}
	return false
}

func (r *Registry) introspectSQLServer(ctx context.Context, dsID string, ent dsCacheEntry) (SchemaResult, error) {
	db, err := r.getNetworkSQLDBWithFP(ctx, ent.driver, dsID, *ent.conn, ent.fp)
	if err != nil {
		return SchemaResult{}, err
	}
	rows, err := db.QueryContext(ctx, `SELECT c.TABLE_SCHEMA, c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE,
		CASE WHEN c.IS_NULLABLE = 'YES' THEN 1 ELSE 0 END,
		CASE WHEN pk.COLUMN_NAME IS NULL THEN 0 ELSE 1 END
		FROM INFORMATION_SCHEMA.COLUMNS c
		LEFT JOIN (
			SELECT ku.TABLE_SCHEMA, ku.TABLE_NAME, ku.COLUMN_NAME
			FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
			JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE ku
				ON ku.CONSTRAINT_NAME = tc.CONSTRAINT_NAME AND ku.TABLE_SCHEMA = tc.TABLE_SCHEMA AND ku.TABLE_NAME = tc.TABLE_NAME
			WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
		) pk ON pk.TABLE_SCHEMA = c.TABLE_SCHEMA AND pk.TABLE_NAME = c.TABLE_NAME AND pk.COLUMN_NAME = c.COLUMN_NAME
		WHERE c.TABLE_SCHEMA NOT IN ('sys', 'INFORMATION_SCHEMA')
		ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION`)
	if err != nil {
		return SchemaResult{}, berr.Internal(berr.CodeExecutionFailed, "SQL Server schema introspection failed", err)
	}
	defer func() { _ = rows.Close() }()
	grouped, order := map[string]*SchemaTable{}, []string(nil)
	for rows.Next() {
		var schema, table, col, dtype string
		var nullable, pk int
		if err := rows.Scan(&schema, &table, &col, &dtype, &nullable, &pk); err != nil {
			return SchemaResult{}, err
		}
		key := schema + "." + table
		if grouped[key] == nil {
			grouped[key], order = &SchemaTable{Schema: schema, Name: table}, append(order, key)
		}
		grouped[key].Columns = append(grouped[key].Columns, SchemaColumn{Name: col, DataType: dtype, Nullable: nullable != 0, PrimaryKey: pk != 0})
	}
	if err := rows.Err(); err != nil {
		return SchemaResult{}, err
	}
	tables := make([]SchemaTable, len(order))
	for i, k := range order {
		tables[i] = *grouped[k]
	}
	return SchemaResult{DatasourceID: dsID, Dialect: "sqlserver", Tables: tables}, nil
}

func (r *Registry) introspectOracle(ctx context.Context, dsID string, ent dsCacheEntry) (SchemaResult, error) {
	db, err := r.getNetworkSQLDBWithFP(ctx, ent.driver, dsID, *ent.conn, ent.fp)
	if err != nil {
		return SchemaResult{}, err
	}
	rows, err := db.QueryContext(ctx, `SELECT c.OWNER, c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE, c.NULLABLE,
		CASE WHEN pk.COLUMN_NAME IS NULL THEN 0 ELSE 1 END
		FROM ALL_TAB_COLUMNS c
		LEFT JOIN (
			SELECT ac.OWNER, ac.TABLE_NAME, acc.COLUMN_NAME
			FROM ALL_CONSTRAINTS ac
			JOIN ALL_CONS_COLUMNS acc ON ac.OWNER = acc.OWNER AND ac.CONSTRAINT_NAME = acc.CONSTRAINT_NAME
			WHERE ac.CONSTRAINT_TYPE = 'P'
		) pk ON pk.OWNER = c.OWNER AND pk.TABLE_NAME = c.TABLE_NAME AND pk.COLUMN_NAME = c.COLUMN_NAME
		WHERE c.OWNER = SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')
		ORDER BY c.OWNER, c.TABLE_NAME, c.COLUMN_ID`)
	if err != nil {
		return SchemaResult{}, berr.Internal(berr.CodeExecutionFailed, "Oracle schema introspection failed", err)
	}
	defer func() { _ = rows.Close() }()
	grouped, order := map[string]*SchemaTable{}, []string(nil)
	for rows.Next() {
		var schema, table, col, dtype, nullable string
		var pk int
		if err := rows.Scan(&schema, &table, &col, &dtype, &nullable, &pk); err != nil {
			return SchemaResult{}, err
		}
		key := schema + "." + table
		if grouped[key] == nil {
			grouped[key], order = &SchemaTable{Schema: schema, Name: table}, append(order, key)
		}
		grouped[key].Columns = append(grouped[key].Columns, SchemaColumn{Name: col, DataType: dtype, Nullable: strings.EqualFold(nullable, "Y"), PrimaryKey: pk != 0})
	}
	if err := rows.Err(); err != nil {
		return SchemaResult{}, err
	}
	tables := make([]SchemaTable, len(order))
	for i, k := range order {
		tables[i] = *grouped[k]
	}
	return SchemaResult{DatasourceID: dsID, Dialect: "oracle", Tables: tables}, nil
}
