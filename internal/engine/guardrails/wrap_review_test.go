package guardrails_test

import (
	"fmt"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
)

const sqlServerCTE = "WITH recent AS (SELECT id, dept, region, created_at FROM dbo.orders WHERE created_at > :since) SELECT id, dept, region, created_at FROM recent"

func assertOuterCTE(t *testing.T, label, sql string) {
	t.Helper()
	if !strings.HasPrefix(sql, "WITH recent AS (") {
		t.Fatalf("%s: CTE must stay on the outer statement:\n%s", label, sql)
	}
	if strings.Count(sql, "WITH recent") != 1 || strings.Contains(sql, "(\nWITH") {
		t.Fatalf("%s: CTE ended up inside a derived table:\n%s", label, sql)
	}
}

// SQL Server rejects a CTE inside a derived table, so every guardrail wrapper
// must hoist the WITH list to the outer statement. Chained wrappers keep
// hoisting it.
func TestSQLServerWrappersHoistCTE(t *testing.T) {
	params := map[string]any{"since": "2026-01-01"}
	qSQL, qParams, err := guardrails.ApplyDeclaredQuery(sqlServerCTE, "sqlserver", testQueryConfig(),
		map[string]any{"status": "eq:paid", "sort": "amount"}, params)
	if err != nil {
		t.Fatalf("ApplyDeclaredQuery: %v", err)
	}
	assertOuterCTE(t, "query", qSQL)
	if qParams["since"] != "2026-01-01" || qParams["__bastion_qf_0_eq"] != "paid" {
		t.Fatalf("query params lost: %#v", qParams)
	}

	agentic := &contract.AgenticConfig{OBOEnabled: true, RowScope: &contract.RowScopeSpec{DepartmentColumn: "dept", RegionColumn: "region"}}
	oSQL, oParams, err := guardrails.ApplyOBORowScope(qSQL, "sqlserver", agentic, &guardrails.OBOIdentity{AccountID: "u1", Department: "d1", Region: "r1"}, qParams)
	if err != nil {
		t.Fatalf("ApplyOBORowScope: %v", err)
	}
	assertOuterCTE(t, "obo", oSQL)
	// The query wrapper's ORDER BY is now inside the OBO derived table, which
	// SQL Server only accepts with OFFSET.
	if !strings.Contains(oSQL, "ORDER BY [amount] ASC\nOFFSET 0 ROWS\n) AS bastion_obo WHERE [dept] = :__bastion_obo_dept AND [region] = :__bastion_obo_region") {
		t.Fatalf("obo wrapper SQL:\n%s", oSQL)
	}
	for _, k := range []string{"since", "__bastion_qf_0_eq", "__bastion_obo_dept", "__bastion_obo_region"} {
		if _, ok := oParams[k]; !ok {
			t.Fatalf("obo params missing %s: %#v", k, oParams)
		}
	}

	cfg := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "created_at", Direction: "DESC"}}, KeyColumns: []string{"id"}}
	kSQL, _, kParams, err := guardrails.ApplyKeysetPagination(oSQL, "sqlserver", cfg, &guardrails.KeysetCursor{Values: []any{"2026-02-01T00:00:00Z", int64(9)}}, 10, oParams)
	if err != nil {
		t.Fatalf("ApplyKeysetPagination: %v", err)
	}
	assertOuterCTE(t, "keyset", kSQL)
	if !strings.HasSuffix(kSQL, ") AS bastion_ks WHERE (([created_at] < :__bastion_ks_0 OR [created_at] IS NULL) OR ([created_at] = :__bastion_ks_0 AND [id] > :__bastion_ks_1)) ORDER BY [created_at] DESC, [id] ASC") {
		t.Fatalf("keyset wrapper SQL:\n%s", kSQL)
	}
	for _, k := range []string{"since", "__bastion_qf_0_eq", "__bastion_obo_dept", "__bastion_obo_region", "__bastion_ks_0", "__bastion_ks_1"} {
		if _, ok := kParams[k]; !ok {
			t.Fatalf("keyset params missing %s: %#v", k, kParams)
		}
	}
}

func TestSQLServerKeysetDropsSupersededInnerOrderBy(t *testing.T) {
	cfg := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "id", Direction: "ASC"}}}
	got, _, _, err := guardrails.ApplyKeysetPagination("SELECT id FROM dbo.t ORDER BY name", "sqlserver", cfg, nil, 5, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got != "SELECT * FROM (\nSELECT id FROM dbo.t\n) AS bastion_ks  ORDER BY [id] ASC" {
		t.Fatalf("got %q", got)
	}
	// TOP depends on its ORDER BY, which SQL Server accepts in a derived table.
	got, _, _, err = guardrails.ApplyKeysetPagination("SELECT TOP 5 id FROM dbo.t ORDER BY name", "sqlserver", cfg, nil, 5, nil)
	if err != nil || !strings.Contains(got, "SELECT TOP 5 id FROM dbo.t ORDER BY name\n)") {
		t.Fatalf("TOP ... ORDER BY must be kept: %q %v", got, err)
	}
	// FOR JSON cannot be wrapped: fail closed instead of sending broken SQL.
	_, _, _, err = guardrails.ApplyKeysetPagination("SELECT id FROM dbo.t FOR JSON PATH", "sqlserver", cfg, nil, 5, nil)
	if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeSQLRejected {
		t.Fatalf("FOR JSON wrap: want SQL rejected, got %v", err)
	}
	// Temporal tables use FOR SYSTEM_TIME, which wraps fine.
	if _, _, _, err := guardrails.ApplyKeysetPagination("SELECT id FROM dbo.t FOR SYSTEM_TIME AS OF '2026-01-01'", "sqlserver", cfg, nil, 5, nil); err != nil {
		t.Fatalf("FOR SYSTEM_TIME wrap: %v", err)
	}
}

func TestKeysetNullSafePredicatesPerDialect(t *testing.T) {
	cfg := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "v", Direction: "ASC"}}, KeyColumns: []string{"id"}}
	cases := []struct {
		dialect string
		values  []any
		where   string
		order   string
	}{
		// PostgreSQL sorts NULL last ascending, so NULL rows follow every value.
		{"postgresql", []any{int64(5), int64(1)}, `WHERE (("v" > :__bastion_ks_0 OR "v" IS NULL) OR ("v" = :__bastion_ks_0 AND ("id" > :__bastion_ks_1 OR "id" IS NULL)))`, `ORDER BY "v" ASC NULLS LAST, "id" ASC NULLS LAST`},
		{"postgresql", []any{nil, int64(1)}, `WHERE ("v" IS NULL AND ("id" > :__bastion_ks_1 OR "id" IS NULL))`, ""},
		// Trino needs the explicit NULLS clause to match.
		{"trino", []any{int64(5), int64(1)}, `WHERE (("v" > :__bastion_ks_0 OR "v" IS NULL) OR`, `ORDER BY "v" ASC NULLS LAST, "id" ASC NULLS LAST`},
		// MySQL sorts NULL first ascending, so after a NULL every value follows.
		{"mysql", []any{nil, int64(1)}, "WHERE (`v` IS NOT NULL OR (`v` IS NULL AND `id` > :__bastion_ks_1))", "ORDER BY `v` ASC, `id` ASC"},
		{"mysql", []any{int64(5), int64(1)}, "WHERE (`v` > :__bastion_ks_0 OR (`v` = :__bastion_ks_0 AND `id` > :__bastion_ks_1))", ""},
		{"sqlserver", []any{nil, nil}, "WHERE ([v] IS NOT NULL OR ([v] IS NULL AND [id] IS NOT NULL))", "ORDER BY [v] ASC, [id] ASC"},
	}
	for _, tc := range cases {
		got, _, params, err := guardrails.ApplyKeysetPagination("SELECT id, v FROM t", tc.dialect, cfg, &guardrails.KeysetCursor{Values: tc.values}, 5, nil)
		if err != nil {
			t.Fatalf("%s: %v", tc.dialect, err)
		}
		if !strings.Contains(got, tc.where) || !strings.Contains(got, tc.order) {
			t.Fatalf("%s %v:\n%s\nwant where %q order %q", tc.dialect, tc.values, got, tc.where, tc.order)
		}
		for i, v := range tc.values {
			if _, bound := params["__bastion_ks_"+string(rune('0'+i))]; bound == (v == nil) {
				t.Fatalf("%s: param %d bound=%v for value %v", tc.dialect, i, bound, v)
			}
		}
	}
	// A cursor on the last possible tuple (all NULL where NULL sorts last).
	got, _, _, err := guardrails.ApplyKeysetPagination("SELECT id, v FROM t", "postgresql", cfg, &guardrails.KeysetCursor{Values: []any{nil, nil}}, 5, nil)
	if err != nil || !strings.Contains(got, "WHERE 1 = 0") {
		t.Fatalf("exhausted cursor: %q %v", got, err)
	}
	if vals, ok := guardrails.ExtractNextCursorValues(map[string]any{"v": nil, "id": int64(3)}, cfg); !ok || vals[0] != nil || vals[1] != int64(3) {
		t.Fatalf("NULL sort value must yield a cursor: %v %v", vals, ok)
	}
}

func TestKeysetSQLPassesDialectReadOnlyAnalyzers(t *testing.T) {
	a, err := sqlast.NewAnalyzer(32, 1)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}
	cfg := &contract.PaginationConfig{
		Mode:       "keyset",
		OrderBy:    []contract.OrderBySpec{{Column: "v", Direction: "DESC"}},
		KeyColumns: []string{"id"},
	}
	for _, dialect := range []string{"postgresql", "mysql", "sqlite", "oracle", "trino", "clickhouse", "sqlserver"} {
		for _, vals := range [][]any{{"2026-01-01", int64(3)}, {nil, int64(3)}, {nil, nil}} {
			q, _, params, err := guardrails.ApplyKeysetPagination("SELECT id, v FROM orders WHERE status = :status", dialect, cfg, &guardrails.KeysetCursor{Values: vals}, 5, map[string]any{"status": "paid"})
			if err != nil {
				t.Fatalf("%s %v: %v", dialect, vals, err)
			}
			for k, v := range params {
				q = strings.ReplaceAll(q, ":"+k, sqlLiteralForTest(v))
			}
			if _, err := a.ValidateReadOnly(q, dialect); err != nil {
				t.Fatalf("%s %v analyzer rejected keyset SQL %q: %v", dialect, vals, q, err)
			}
		}
	}
}

func sqlLiteralForTest(v any) string {
	if v == nil {
		return "NULL"
	}
	switch x := v.(type) {
	case string:
		return "'" + x + "'"
	default:
		return fmt.Sprint(x)
	}
}
