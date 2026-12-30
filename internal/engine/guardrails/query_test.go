package guardrails_test

import (
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
)

func testQueryConfig() *contract.QueryConfig {
	return &contract.QueryConfig{
		Filters: []contract.FilterField{
			{Name: "status", Column: "order_status", Type: "STRING", Operators: []string{"eq", "in", "like"}, MaxValues: 20},
			{Name: "amount", Column: "amount", Type: "NUMBER", Operators: []string{"gte", "lte", "lt", "between"}},
			{Name: "closed", Column: "closed_at", Type: "TIMESTAMP", Operators: []string{"isnull", "notnull"}},
		},
		Sort: &contract.SortConfig{
			Param:   "sort",
			Columns: map[string]string{"created": "created_at", "amount": "amount"},
			Default: "-created",
			MaxKeys: 2,
		},
	}
}

func TestApplyDeclaredQueryFiltersAndSort(t *testing.T) {
	sql, params, err := guardrails.ApplyDeclaredQuery(
		"SELECT * FROM orders;",
		"postgresql",
		testQueryConfig(),
		map[string]any{"status": "eq:paid", "amount": "gte:10.5", "sort": "amount,-created"},
		map[string]any{"tenant": "t1"},
	)
	if err != nil {
		t.Fatalf("ApplyDeclaredQuery: %v", err)
	}
	for _, want := range []string{`"order_status" = :__bastion_qf_0_eq`, `"amount" >= :__bastion_qf_1_gte`, `ORDER BY "amount" ASC, "created_at" DESC`} {
		if !strings.Contains(sql, want) {
			t.Fatalf("SQL missing %q:\n%s", want, sql)
		}
	}
	if strings.Contains(sql, ";") {
		t.Fatalf("trailing semicolon was not stripped:\n%s", sql)
	}
	if params["__bastion_qf_0_eq"] != "paid" || params["__bastion_qf_1_gte"] != 10.5 {
		t.Fatalf("unexpected filter params: %#v", params)
	}
	if params["tenant"] != "t1" {
		t.Fatalf("bound params were not preserved: %#v", params)
	}
}

func TestApplyDeclaredQueryInListAndRepeatedValues(t *testing.T) {
	for name, raw := range map[string]any{
		"prefixed": "in:paid,pending",
		"repeated": []string{"paid", "pending"},
		"array":    []any{"paid", "pending"},
	} {
		t.Run(name, func(t *testing.T) {
			sql, params, err := guardrails.ApplyDeclaredQuery(
				"SELECT * FROM orders", "postgresql", testQueryConfig(),
				map[string]any{"status": raw},
				map[string]any{},
			)
			if err != nil {
				t.Fatalf("ApplyDeclaredQuery: %v", err)
			}
			if !strings.Contains(sql, `"order_status" IN (:__bastion_qf_0_in_0, :__bastion_qf_0_in_1)`) {
				t.Fatalf("unexpected IN clause:\n%s", sql)
			}
			if params["__bastion_qf_0_in_0"] != "paid" || params["__bastion_qf_0_in_1"] != "pending" {
				t.Fatalf("unexpected params: %#v", params)
			}
		})
	}
}

func TestApplyDeclaredQuerySuffixOperatorsAndBetween(t *testing.T) {
	sql, params, err := guardrails.ApplyDeclaredQuery(
		"SELECT * FROM orders", "postgresql", testQueryConfig(),
		map[string]any{"amount_gte": "100", "amount_lt": "500", "amount_between": "10,20"},
		map[string]any{},
	)
	if err != nil {
		t.Fatalf("ApplyDeclaredQuery: %v", err)
	}
	for _, want := range []string{
		`"amount" >= :__bastion_qf_1_gte`,
		`"amount" < :__bastion_qf_1_lt`,
		`"amount" BETWEEN :__bastion_qf_1_between_lo AND :__bastion_qf_1_between_hi`,
	} {
		if !strings.Contains(sql, want) {
			t.Fatalf("SQL missing %q:\n%s", want, sql)
		}
	}
	if params["__bastion_qf_1_gte"] != 100.0 || params["__bastion_qf_1_between_lo"] != 10.0 || params["__bastion_qf_1_between_hi"] != 20.0 {
		t.Fatalf("unexpected params: %#v", params)
	}
}

func TestApplyDeclaredQueryNullChecksAndDefaultSort(t *testing.T) {
	sql, _, err := guardrails.ApplyDeclaredQuery(
		"SELECT * FROM orders", "postgresql", testQueryConfig(),
		map[string]any{"closed": "notnull"},
		map[string]any{},
	)
	if err != nil {
		t.Fatalf("ApplyDeclaredQuery: %v", err)
	}
	if !strings.Contains(sql, `"closed_at" IS NOT NULL`) {
		t.Fatalf("unexpected null predicate:\n%s", sql)
	}
	if !strings.Contains(sql, `ORDER BY "created_at" DESC`) {
		t.Fatalf("default sort was not applied:\n%s", sql)
	}
}

func TestApplyDeclaredQueryRejectsUnsafeInput(t *testing.T) {
	cases := map[string]map[string]any{
		"unknown sort key":     {"sort": "amount; DROP TABLE orders"},
		"repeated sort key":    {"sort": "amount,-amount"},
		"operator not allowed": {"amount": "like:1%"},
		"bad number":           {"amount": "gte:not-a-number"},
		"too many in values":   {"status": "in:" + strings.Repeat("a,", 30) + "b"},
		"list without in":      {"amount": []string{"1", "2"}},
	}
	for name, request := range cases {
		t.Run(name, func(t *testing.T) {
			if _, _, err := guardrails.ApplyDeclaredQuery(
				"SELECT * FROM orders", "postgresql", testQueryConfig(), request, map[string]any{},
			); err == nil {
				t.Fatalf("expected request to be rejected: %#v", request)
			}
		})
	}
}

func TestApplyDeclaredQueryDialectQuoting(t *testing.T) {
	cfg := &contract.QueryConfig{Filters: []contract.FilterField{{Name: "status", Column: "order_status", Type: "STRING", Operators: []string{"eq"}}}}
	pgSQL, _, err := guardrails.ApplyDeclaredQuery("SELECT * FROM orders", "postgresql", cfg, map[string]any{"status": "paid"}, map[string]any{})
	if err != nil {
		t.Fatalf("postgresql: %v", err)
	}
	if !strings.Contains(pgSQL, `) AS bastion_query WHERE "order_status" = :__bastion_qf_0_eq`) {
		t.Fatalf("unexpected postgresql SQL:\n%s", pgSQL)
	}
	mySQL, _, err := guardrails.ApplyDeclaredQuery("SELECT * FROM orders", "mysql", cfg, map[string]any{"status": "paid"}, map[string]any{})
	if err != nil {
		t.Fatalf("mysql: %v", err)
	}
	if !strings.Contains(mySQL, ") AS bastion_query WHERE `order_status` = :__bastion_qf_0_eq") {
		t.Fatalf("unexpected mysql SQL:\n%s", mySQL)
	}
	msSQL, _, err := guardrails.ApplyDeclaredQuery("SELECT * FROM orders", "sqlserver", cfg, map[string]any{"status": "paid"}, map[string]any{})
	if err != nil {
		t.Fatalf("sqlserver: %v", err)
	}
	if !strings.Contains(msSQL, "[order_status] = :__bastion_qf_0_eq") {
		t.Fatalf("unexpected sqlserver SQL:\n%s", msSQL)
	}
	oraSQL, _, err := guardrails.ApplyDeclaredQuery("SELECT * FROM orders", "oracle", cfg, map[string]any{"status": "paid"}, map[string]any{})
	if err != nil {
		t.Fatalf("oracle: %v", err)
	}
	if !strings.Contains(oraSQL, ") bastion_query WHERE order_status = :__bastion_qf_0_eq") {
		t.Fatalf("unexpected oracle SQL:\n%s", oraSQL)
	}
}

func TestApplyDeclaredQueryBindsFilterValues(t *testing.T) {
	payload := "paid'; DROP TABLE orders; --"
	sql, params, err := guardrails.ApplyDeclaredQuery(
		"SELECT * FROM orders", "postgresql", testQueryConfig(),
		map[string]any{"status": payload},
		map[string]any{},
	)
	if err != nil {
		t.Fatalf("ApplyDeclaredQuery: %v", err)
	}
	if strings.Contains(sql, "DROP TABLE") || strings.Contains(sql, payload) {
		t.Fatalf("caller value leaked into SQL:\n%s", sql)
	}
	if params["__bastion_qf_0_eq"] != payload {
		t.Fatalf("caller value was not bound intact: %#v", params)
	}
}

func TestApplyDeclaredQueryWithoutRequestIsNoOp(t *testing.T) {
	cfg := &contract.QueryConfig{Filters: []contract.FilterField{{Name: "status", Column: "order_status", Type: "STRING", Operators: []string{"eq"}}}}
	in := "SELECT * FROM orders"
	out, params, err := guardrails.ApplyDeclaredQuery(in, "postgresql", cfg, map[string]any{}, map[string]any{})
	if err != nil {
		t.Fatalf("ApplyDeclaredQuery: %v", err)
	}
	if out != in {
		t.Fatalf("query should be unchanged without filters:\n%s", out)
	}
	if len(params) != 0 {
		t.Fatalf("unexpected params: %#v", params)
	}
}

func TestNullFilterFalsyValueSkipsPredicate(t *testing.T) {
	cfg := testQueryConfig()
	for _, tc := range []struct {
		name    string
		req     map[string]any
		wantSQL string
		absent  string
	}{
		{"suffix false", map[string]any{"closed_isnull": "false"}, "WHERE", "closed_at"},
		{"suffix numeric 0", map[string]any{"closed_notnull": 0}, "WHERE", "closed_at"},
		{"suffix true", map[string]any{"closed_isnull": "true"}, `"closed_at" IS NULL`, ""},
	} {
		sql, _, err := guardrails.ApplyDeclaredQuery("SELECT * FROM orders", "postgresql", cfg, tc.req, map[string]any{})
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if tc.absent != "" {
			if strings.Contains(sql, tc.absent) {
				t.Fatalf("%s: false null flag must not filter on %s: %s", tc.name, tc.absent, sql)
			}
		} else if !strings.Contains(sql, tc.wantSQL) {
			t.Fatalf("%s: sql=%s want %s", tc.name, sql, tc.wantSQL)
		}
	}
}
