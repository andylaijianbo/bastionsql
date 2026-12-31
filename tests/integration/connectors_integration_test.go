//go:build integration

package integration_test

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
)

type engineSpec struct {
	name        string
	envVar      string
	dialect     string
	setupDriver string
	tablePrefix string
	createSQL   func(table string) string
	dropSQL     func(table string) string
}

func connectorSpecs() []engineSpec {
	return []engineSpec{
		{
			name:        "postgres",
			envVar:      "BASTION_IT_POSTGRES_DSN",
			dialect:     "postgresql",
			setupDriver: "pgx",
			createSQL: func(tbl string) string {
				return fmt.Sprintf(`CREATE TABLE %s (
					id INTEGER PRIMARY KEY,
					status TEXT NOT NULL,
					department TEXT NOT NULL,
					region TEXT NOT NULL,
					amount_cents INTEGER NOT NULL
				)`, tbl)
			},
			dropSQL: func(tbl string) string { return "DROP TABLE IF EXISTS " + tbl },
		},
		{
			name:        "clickhouse",
			envVar:      "BASTION_IT_CLICKHOUSE_DSN",
			dialect:     "clickhouse",
			setupDriver: "clickhouse",
			createSQL: func(tbl string) string {
				return fmt.Sprintf(`CREATE TABLE %s (
					id Int32,
					status String,
					department String,
					region String,
					amount_cents Int32
				) ENGINE = MergeTree() ORDER BY id`, tbl)
			},
			dropSQL: func(tbl string) string { return "DROP TABLE IF EXISTS " + tbl },
		},
		{
			name:        "sqlserver",
			envVar:      "BASTION_IT_SQLSERVER_DSN",
			dialect:     "sqlserver",
			setupDriver: "sqlserver",
			tablePrefix: "dbo.",
			createSQL: func(tbl string) string {
				return fmt.Sprintf(`CREATE TABLE %s (
					id INT PRIMARY KEY,
					status NVARCHAR(64) NOT NULL,
					department NVARCHAR(64) NOT NULL,
					region NVARCHAR(32) NOT NULL,
					amount_cents INT NOT NULL
				)`, tbl)
			},
			dropSQL: func(tbl string) string { return "DROP TABLE IF EXISTS " + tbl },
		},
		{
			name:        "oracle",
			envVar:      "BASTION_IT_ORACLE_DSN",
			dialect:     "oracle",
			setupDriver: "oracle",
			createSQL: func(tbl string) string {
				return fmt.Sprintf(`CREATE TABLE %s (
					id NUMBER(10) PRIMARY KEY,
					status VARCHAR2(64) NOT NULL,
					department VARCHAR2(64) NOT NULL,
					region VARCHAR2(32) NOT NULL,
					amount_cents NUMBER(10) NOT NULL
				)`, tbl)
			},
			dropSQL: func(tbl string) string { return "DROP TABLE " + tbl + " PURGE" },
		},
		{
			name:        "trino",
			envVar:      "BASTION_IT_TRINO_DSN",
			dialect:     "trino",
			setupDriver: "trino",
			createSQL: func(tbl string) string {
				return fmt.Sprintf(`CREATE TABLE %s (
					id INTEGER,
					status VARCHAR,
					department VARCHAR,
					region VARCHAR,
					amount_cents INTEGER
				)`, tbl)
			},
			dropSQL: func(tbl string) string { return "DROP TABLE IF EXISTS " + tbl },
		},
	}
}

func TestConnectorsIntegration(t *testing.T) {
	analyzer, err := sqlast.NewAnalyzer(128, 2)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}

	for _, spec := range connectorSpecs() {
		t.Run(spec.name, func(t *testing.T) {
			dsn := strings.TrimSpace(os.Getenv(spec.envVar))
			if dsn == "" {
				t.Skipf("%s not set; skipping %s integration test", spec.envVar, spec.name)
			}
			runConnectorSuite(t, spec, dsn, analyzer)
		})
	}
}

func runConnectorSuite(t *testing.T, spec engineSpec, dsn string, analyzer *sqlast.Analyzer) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	// Keep table names short for Oracle compatibility (<= 30 chars).
	var suffix [4]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	baseTable := "bit_ord_" + hex.EncodeToString(suffix[:])
	fullTable := spec.tablePrefix + baseTable

	// Seed table via the database/sql driver registered by datasource imports.
	setupDB := seedFixture(t, ctx, spec, dsn, fullTable)
	if spec.name == "oracle" {
		// Reads run in a read-only transaction, which cannot see a table
		// created in the same second (ORA-01466).
		waitReadOnlyReadable(t, ctx, setupDB, "SELECT id FROM "+fullTable)
	}

	dsID := "it-" + spec.name
	reg := newIntegrationRegistry(t, ctx, dsID, spec.dialect, dsn)

	t.Run("TestConnection", func(t *testing.T) {
		res := reg.TestConnection(ctx, dsID)
		if !res.OK {
			t.Fatalf("TestConnection(%s) failed: %s", spec.name, res.Error)
		}
	})

	t.Run("IntrospectSchema", func(t *testing.T) {
		schema, err := reg.IntrospectSchema(ctx, dsID)
		if err != nil {
			t.Fatalf("IntrospectSchema(%s): %v", spec.name, err)
		}
		var found *datasource.SchemaTable
		for i := range schema.Tables {
			if strings.EqualFold(schema.Tables[i].Name, baseTable) {
				found = &schema.Tables[i]
				break
			}
		}
		if found == nil {
			t.Fatalf("table %q not found in introspected schema for %s (%d tables)", baseTable, spec.name, len(schema.Tables))
		}
		cols := make(map[string]bool, len(found.Columns))
		for _, c := range found.Columns {
			cols[strings.ToLower(c.Name)] = true
		}
		for _, want := range []string{"id", "status", "department", "region", "amount_cents"} {
			if !cols[want] {
				t.Fatalf("column %q missing in %s.%s: %+v", want, spec.name, baseTable, found.Columns)
			}
		}
	})

	baseSQL := fmt.Sprintf("SELECT id, status, department, region, amount_cents FROM %s", fullTable)

	t.Run("ParameterizedReadOnly", func(t *testing.T) {
		q := baseSQL + " WHERE status = :status ORDER BY id ASC"
		res := execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, q, map[string]any{"status": "paid"}, 100)
		if res.Truncated {
			t.Fatalf("expected untruncated result, got truncated=true")
		}
		assertIDs(t, res.Rows, []int64{1, 2, 3, 5})
	})

	t.Run("RowTruncation", func(t *testing.T) {
		q := baseSQL + " ORDER BY id ASC"
		res := execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, q, nil, 2)
		if !res.Truncated || res.RowCount != 2 || len(res.Rows) != 2 {
			t.Fatalf("expected 2 rows with truncated=true, got rowCount=%d len=%d truncated=%v", res.RowCount, len(res.Rows), res.Truncated)
		}
		assertIDs(t, res.Rows, []int64{1, 2})
	})

	// Row bounding must keep the query's own ORDER BY and allow CTEs and
	// unnamed expressions (SQL Server and Trino bound at the top level).
	t.Run("OrderedBoundedRead", func(t *testing.T) {
		q := baseSQL + " ORDER BY id DESC"
		res := execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, q, nil, 3)
		if !res.Truncated {
			t.Fatalf("expected truncated result")
		}
		assertIDs(t, res.Rows, []int64{5, 4, 3})
	})

	t.Run("CTEOrderedRead", func(t *testing.T) {
		q := fmt.Sprintf("WITH paid AS (SELECT id, amount_cents FROM %s WHERE status = :status) SELECT id FROM paid ORDER BY amount_cents DESC", fullTable)
		res := execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, q, map[string]any{"status": "paid"}, 100)
		assertIDs(t, res.Rows, []int64{5, 3, 2, 1})
	})

	t.Run("CTEUnorderedTruncated", func(t *testing.T) {
		q := fmt.Sprintf("WITH c AS (SELECT id FROM %s) SELECT id FROM c", fullTable)
		res := execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, q, nil, 2)
		if !res.Truncated || res.RowCount != 2 {
			t.Fatalf("expected 2 truncated rows, got rowCount=%d truncated=%v", res.RowCount, res.Truncated)
		}
	})

	t.Run("AggregateWithoutAlias", func(t *testing.T) {
		q := fmt.Sprintf("SELECT COUNT(*), MAX(amount_cents) FROM %s", fullTable)
		res := execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, q, nil, 10)
		if res.RowCount != 1 {
			t.Fatalf("expected one aggregate row, got %d", res.RowCount)
		}
	})

	if spec.name == "sqlserver" || spec.name == "trino" || spec.name == "oracle" {
		t.Run("UnionOrderedRead", func(t *testing.T) {
			q := fmt.Sprintf("SELECT id FROM %s WHERE id < 3 UNION ALL SELECT id FROM %s WHERE id > 3 ORDER BY id DESC", fullTable, fullTable)
			res := execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, q, nil, 3)
			assertIDs(t, res.Rows, []int64{5, 4, 2})
		})
	}

	// A set operation of unnamed or duplicate columns cannot sit in a
	// derived table on SQL Server (Msg 8155/8156); it runs unbounded at the
	// top level and is capped client-side.
	t.Run("UnionOfUnnamedColumns", func(t *testing.T) {
		q := fmt.Sprintf("SELECT COUNT(*), MAX(id) FROM %s UNION ALL SELECT COUNT(*), MAX(id) FROM %s", fullTable, fullTable)
		res := execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, q, nil, 1)
		if res.RowCount != 1 || !res.Truncated {
			t.Fatalf("expected 1 row truncated, got rowCount=%d truncated=%v", res.RowCount, res.Truncated)
		}
	})

	if spec.name == "trino" {
		// limit and fetch are non-reserved in Trino. Only the clause that ends
		// the statement may be treated as the row limit.
		t.Run("NonReservedLimitAndFetchIdentifiers", func(t *testing.T) {
			q := fmt.Sprintf("SELECT id, amount_cents AS limit, 100 AS fetch FROM %s ORDER BY id LIMIT 1000", fullTable)
			res := execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, q, nil, 2)
			if !res.Truncated || !strings.HasSuffix(res.DriverSQL, "LIMIT 3") {
				t.Fatalf("trailing LIMIT not tightened: truncated=%v sql=%q", res.Truncated, res.DriverSQL)
			}
			assertIDs(t, res.Rows, []int64{1, 2})
			q = fmt.Sprintf("SELECT t.id, 100 AS fetch FROM %s t ORDER BY t.id", fullTable)
			res = execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, q, nil, 2)
			assertIDs(t, res.Rows, []int64{1, 2})
		})
	}

	// Guardrail wrappers over a CTE must hoist it (SQL Server rejects a CTE
	// inside a derived table) and keep the keyset order on every engine.
	t.Run("CTEKeysetWrapping", func(t *testing.T) {
		cte := fmt.Sprintf("WITH base AS (SELECT id, department, region FROM %s) SELECT id, department, region FROM base", fullTable)
		cfg := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "id", Direction: "DESC"}}, DefaultPageSize: 2, MaxPageSize: 10}
		page1SQL, size, params, err := guardrails.ApplyKeysetPagination(cte, spec.dialect, cfg, nil, 2, nil)
		if err != nil {
			t.Fatalf("ApplyKeysetPagination: %v", err)
		}
		assertIDs(t, execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, page1SQL, params, size).Rows, []int64{5, 4})
		page2SQL, size, params, err := guardrails.ApplyKeysetPagination(cte, spec.dialect, cfg, &guardrails.KeysetCursor{Values: []any{int64(4)}}, 2, nil)
		if err != nil {
			t.Fatalf("ApplyKeysetPagination page 2: %v", err)
		}
		assertIDs(t, execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, page2SQL, params, size).Rows, []int64{3, 2})
	})

	// Keyset pages over a nullable sort key return every row once, with NULL
	// placed where the dialect's keyset ORDER BY puts it.
	t.Run("KeysetNullableSortKey", func(t *testing.T) {
		base := fmt.Sprintf("SELECT id, CASE WHEN id IN (2, 4) THEN NULL ELSE amount_cents END AS v FROM %s", fullTable)
		cfg := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "v", Direction: "ASC"}}, KeyColumns: []string{"id"}, DefaultPageSize: 2, MaxPageSize: 10}
		want := []int64{1, 3, 5, 2, 4} // NULL sorts last ascending
		if spec.name == "sqlserver" {
			want = []int64{2, 4, 1, 3, 5} // SQL Server sorts NULL first
		}
		var got []map[string]any
		var cur *guardrails.KeysetCursor
		for page := 0; page < 10; page++ {
			pageSQL, size, params, err := guardrails.ApplyKeysetPagination(base, spec.dialect, cfg, cur, 2, nil)
			if err != nil {
				t.Fatalf("ApplyKeysetPagination: %v", err)
			}
			res := execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, pageSQL, params, size)
			got = append(got, res.Rows...)
			if !res.Truncated {
				break
			}
			vals, ok := guardrails.ExtractNextCursorValues(res.Rows[len(res.Rows)-1], cfg)
			if !ok {
				t.Fatalf("no cursor from %#v", res.Rows[len(res.Rows)-1])
			}
			cur = &guardrails.KeysetCursor{Values: normalizeCursorValues(vals)}
		}
		assertIDs(t, got, want)
	})

	t.Run("OBODerivedTableWrapping", func(t *testing.T) {
		oboCfg := &contract.AgenticConfig{
			OBOEnabled: true,
			RowScope: &contract.RowScopeSpec{
				DepartmentColumn: "department",
				RegionColumn:     "region",
			},
		}
		oboID := &guardrails.OBOIdentity{AccountID: "acct-it", Department: "finance", Region: "us"}
		wrapped, params, err := guardrails.ApplyOBORowScope(baseSQL, spec.dialect, oboCfg, oboID, nil)
		if err != nil {
			t.Fatalf("ApplyOBORowScope: %v", err)
		}
		assertNoOracleAsAlias(t, spec.dialect, wrapped, "bastion_obo")
		wrapped += " ORDER BY id ASC"
		res := execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, wrapped, params, 100)
		assertIDs(t, res.Rows, []int64{1, 4, 5})
	})

	t.Run("KeysetDerivedTableWrapping", func(t *testing.T) {
		pgCfg := &contract.PaginationConfig{
			Mode:            "keyset",
			OrderBy:         []contract.OrderBySpec{{Column: "id", Direction: "ASC"}},
			DefaultPageSize: 2,
			MaxPageSize:     10,
		}
		page1SQL, page1Size, page1Params, err := guardrails.ApplyKeysetPagination(baseSQL, spec.dialect, pgCfg, nil, 2, nil)
		if err != nil {
			t.Fatalf("ApplyKeysetPagination page 1: %v", err)
		}
		assertNoOracleAsAlias(t, spec.dialect, page1SQL, "bastion_ks")
		page1 := execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, page1SQL, page1Params, page1Size)
		assertIDs(t, page1.Rows, []int64{1, 2})

		cursor := &guardrails.KeysetCursor{Values: []any{int64(2)}}
		page2SQL, page2Size, page2Params, err := guardrails.ApplyKeysetPagination(baseSQL, spec.dialect, pgCfg, cursor, 2, nil)
		if err != nil {
			t.Fatalf("ApplyKeysetPagination page 2: %v", err)
		}
		assertNoOracleAsAlias(t, spec.dialect, page2SQL, "bastion_ks")
		page2 := execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, page2SQL, page2Params, page2Size)
		assertIDs(t, page2.Rows, []int64{3, 4})
	})

	t.Run("QueryDerivedTableWrapping", func(t *testing.T) {
		qCfg := &contract.QueryConfig{
			Filters: []contract.FilterField{
				{Name: "status", Column: "status", Type: "STRING", Operators: []string{"eq"}},
				{Name: "amount_cents", Column: "amount_cents", Type: "INTEGER", Operators: []string{"gte"}},
			},
			Sort: &contract.SortConfig{
				Param:   "sort",
				Columns: map[string]string{"id": "id"},
				MaxKeys: 2,
			},
		}
		req := map[string]any{
			"status":           "paid",
			"amount_cents_gte": "2000",
			"sort":             "-id",
		}
		wrapped, params, err := guardrails.ApplyDeclaredQuery(baseSQL, spec.dialect, qCfg, req, nil)
		if err != nil {
			t.Fatalf("ApplyDeclaredQuery: %v", err)
		}
		assertNoOracleAsAlias(t, spec.dialect, wrapped, "bastion_query")
		res := execAnalyzed(t, ctx, analyzer, reg, dsID, spec.dialect, wrapped, params, 100)
		assertIDs(t, res.Rows, []int64{5, 3, 2})
	})
}

func seedFixture(t *testing.T, ctx context.Context, spec engineSpec, dsn, table string) *sql.DB {
	t.Helper()
	db, err := sql.Open(spec.setupDriver, dsn)
	if err != nil {
		t.Fatalf("sql.Open(%s): %v", spec.setupDriver, err)
	}
	t.Cleanup(func() { _ = db.Close() })

	var lastErr error
	for attempt := 0; attempt < 20; attempt++ {
		if err := db.PingContext(ctx); err == nil {
			lastErr = nil
			break
		} else {
			lastErr = err
		}
		select {
		case <-ctx.Done():
			t.Fatalf("context cancelled waiting for %s: %v", spec.name, lastErr)
		case <-time.After(1 * time.Second):
		}
	}
	if lastErr != nil {
		t.Fatalf("ping %s failed: %v", spec.name, lastErr)
	}

	if _, err := db.ExecContext(ctx, spec.createSQL(table)); err != nil {
		t.Fatalf("create table on %s: %v", spec.name, err)
	}
	t.Cleanup(func() {
		dropCtx, dropCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer dropCancel()
		_, _ = db.ExecContext(dropCtx, spec.dropSQL(table))
	})

	inserts := []string{
		fmt.Sprintf("INSERT INTO %s (id, status, department, region, amount_cents) VALUES (1, 'paid', 'finance', 'us', 1000)", table),
		fmt.Sprintf("INSERT INTO %s (id, status, department, region, amount_cents) VALUES (2, 'paid', 'finance', 'eu', 2000)", table),
		fmt.Sprintf("INSERT INTO %s (id, status, department, region, amount_cents) VALUES (3, 'paid', 'sales', 'us', 3000)", table),
		fmt.Sprintf("INSERT INTO %s (id, status, department, region, amount_cents) VALUES (4, 'pending', 'finance', 'us', 4000)", table),
		fmt.Sprintf("INSERT INTO %s (id, status, department, region, amount_cents) VALUES (5, 'paid', 'finance', 'us', 5000)", table),
	}
	for _, stmt := range inserts {
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			t.Fatalf("insert fixture on %s (%s): %v", spec.name, stmt, err)
		}
	}
	return db
}

func execAnalyzed(
	t *testing.T,
	ctx context.Context,
	analyzer *sqlast.Analyzer,
	reg *datasource.Registry,
	dsID, dialect, rawSQL string,
	params map[string]any,
	maxRows int,
) datasource.QueryResult {
	t.Helper()
	analysis, err := analyzer.ValidateReadOnly(rawSQL, dialect)
	if err != nil {
		t.Fatalf("ValidateReadOnly(%s) failed for %q: %v", dialect, rawSQL, err)
	}
	args := make([]any, len(analysis.Bindings))
	for i, b := range analysis.Bindings {
		val, ok := params[b.Name]
		if !ok {
			t.Fatalf("missing parameter %q for %q", b.Name, analysis.DriverSQL)
		}
		args[i] = val
	}
	res, err := reg.ExecuteReadOnly(ctx, dsID, analysis.DriverSQL, args, 15000, maxRows)
	if err != nil {
		t.Fatalf("ExecuteReadOnly(%s) failed for %q: %v (cause: %v)", dialect, analysis.DriverSQL, err, errors.Unwrap(err))
	}
	return res
}

func assertNoOracleAsAlias(t *testing.T, dialect, sqlText, alias string) {
	t.Helper()
	if sqlast.NormalizeDialect(dialect) == "oracle" && strings.Contains(strings.ToLower(sqlText), "as "+strings.ToLower(alias)) {
		t.Fatalf("Oracle derived table must not use AS keyword for alias %q: %s", alias, sqlText)
	}
}

func assertIDs(t *testing.T, rows []map[string]any, want []int64) {
	t.Helper()
	got := make([]int64, len(rows))
	for i, row := range rows {
		raw, ok := lookupCaseInsensitive(row, "id")
		if !ok {
			t.Fatalf("row %d missing id column: %#v", i, row)
		}
		n, err := toInt64(raw)
		if err != nil {
			t.Fatalf("row %d invalid id %T(%v): %v", i, raw, raw, err)
		}
		got[i] = n
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("row IDs mismatch: got %v, want %v", got, want)
	}
}

func lookupCaseInsensitive(row map[string]any, col string) (any, bool) {
	if v, ok := row[col]; ok {
		return v, true
	}
	for k, v := range row {
		if strings.EqualFold(k, col) {
			return v, true
		}
	}
	return nil, false
}

func toInt64(v any) (int64, error) {
	switch x := v.(type) {
	case int:
		return int64(x), nil
	case int8:
		return int64(x), nil
	case int16:
		return int64(x), nil
	case int32:
		return int64(x), nil
	case int64:
		return x, nil
	case uint:
		return int64(x), nil
	case uint8:
		return int64(x), nil
	case uint16:
		return int64(x), nil
	case uint32:
		return int64(x), nil
	case uint64:
		return int64(x), nil
	case float32:
		return int64(x), nil
	case float64:
		return int64(x), nil
	case string:
		return strconv.ParseInt(strings.TrimSpace(x), 10, 64)
	default:
		return 0, fmt.Errorf("unsupported numeric type %T", v)
	}
}

// normalizeCursorValues sends cursor values through the signed cursor
// encoding, as a client round trip does.
func normalizeCursorValues(vals []any) []any {
	key := []byte("connectors-integration-cursor-key")
	tok, err := guardrails.EncodeKeysetCursor(key, guardrails.KeysetCursor{APIID: "it", ReleaseNo: 1, DefinitionHash: "h", Values: vals})
	if err != nil {
		panic(err)
	}
	cur, err := guardrails.DecodeKeysetCursor(key, tok, "it", 1, "h")
	if err != nil {
		panic(err)
	}
	return cur.Values
}
