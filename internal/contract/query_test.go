package contract_test

import (
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
)

func queryDef(cfg *contract.QueryConfig) contract.APIDefinition {
	return contract.APIDefinition{
		API: contract.APIMeta{
			ID: "orders-query", Name: "Orders query", Kind: contract.KindSQLRead,
			Method: "GET", Path: "/v1/orders-query", DataSource: "ds", Query: cfg,
		},
		SQL:    "SELECT order_id, status, amount FROM orders",
		Params: []params.ParamDef{{Name: "tenant", Type: "STRING", Source: "QUERY"}},
	}
}

func TestCompileQueryConfigNormalizesDefaults(t *testing.T) {
	ir, err := contract.CompileCapabilityIR("orders-query", queryDef(&contract.QueryConfig{
		Filters: []contract.FilterField{
			{Name: "status", Column: "status"},
			{Name: "amount", Column: "amount", Type: "number", Operators: []string{"gte", "lte", "GTE"}},
		},
		Sort: &contract.SortConfig{Columns: map[string]string{"created": "created_at"}},
	}))
	if err != nil {
		t.Fatalf("CompileCapabilityIR: %v", err)
	}
	f := ir.Query.Filters[0]
	if f.Type != "STRING" || len(f.Operators) != 1 || f.Operators[0] != "eq" || f.MaxValues != 50 {
		t.Fatalf("unexpected filter defaults: %#v", f)
	}
	if len(ir.Query.Filters[1].Operators) != 2 {
		t.Fatalf("duplicate operators were not collapsed: %#v", ir.Query.Filters[1].Operators)
	}
	if ir.Query.Sort.Param != "sort" || ir.Query.Sort.MaxKeys != 3 {
		t.Fatalf("unexpected sort defaults: %#v", ir.Query.Sort)
	}
}

func TestCompileQueryConfigRejectsInvalidDeclarations(t *testing.T) {
	cases := map[string]*contract.QueryConfig{
		"reserved parameter name": {Filters: []contract.FilterField{{Name: "tenant", Column: "tenant_id"}}},
		"reserved query key":      {Filters: []contract.FilterField{{Name: "cursor", Column: "id"}}},
		"bad column":              {Filters: []contract.FilterField{{Name: "status", Column: "status; DROP TABLE orders"}}},
		"bad operator":            {Filters: []contract.FilterField{{Name: "status", Column: "status", Operators: []string{"union"}}}},
		"like on integer":         {Filters: []contract.FilterField{{Name: "amount", Column: "amount", Type: "INTEGER", Operators: []string{"like"}}}},
		"unknown sort key":        {Sort: &contract.SortConfig{Columns: map[string]string{"created": "created_at"}, Default: "-missing"}},
		"empty sort columns":      {Sort: &contract.SortConfig{Columns: map[string]string{}}},
	}
	for name, cfg := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := contract.CompileCapabilityIR("orders-query", queryDef(cfg)); err == nil {
				t.Fatalf("expected compile to fail for %s", name)
			}
		})
	}
}

func TestCompileQueryConfigRejectsMaskedFilterColumn(t *testing.T) {
	def := queryDef(&contract.QueryConfig{Filters: []contract.FilterField{{Name: "email", Column: "customer_email"}}})
	def.Fields = []contract.FieldDef{{Name: "customer_email", Type: "TEXT", Permission: contract.FieldMasked}}
	if _, err := contract.CompileCapabilityIR("orders-query", def); err == nil {
		t.Fatal("expected masked columns to be rejected as filter inputs")
	}
}

func TestCompileQueryConfigRejectsKeysetSortCombination(t *testing.T) {
	def := queryDef(&contract.QueryConfig{Sort: &contract.SortConfig{Columns: map[string]string{"created": "created_at"}}})
	def.API.Pagination = &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "created_at", Direction: "DESC"}}}
	if _, err := contract.CompileCapabilityIR("orders-query", def); err == nil {
		t.Fatal("expected keyset pagination and query.sort to conflict")
	}
}

func TestCompileQueryConfigRejectsWriteKind(t *testing.T) {
	def := queryDef(&contract.QueryConfig{Filters: []contract.FilterField{{Name: "status", Column: "status"}}})
	def.API.Kind = contract.KindSQLWrite
	def.API.Method = "POST"
	if _, err := contract.CompileCapabilityIR("orders-query", def); err == nil {
		t.Fatal("expected query filters on a write API to be rejected")
	}
}

func TestConsumerOpenAPIExposesQueryWhitelist(t *testing.T) {
	ir, err := contract.CompileCapabilityIR("orders-query", queryDef(&contract.QueryConfig{
		Filters: []contract.FilterField{{Name: "min_amount", Column: "amount", Type: "NUMBER", Operators: []string{"gte", "lte"}}},
		Sort:    &contract.SortConfig{Columns: map[string]string{"created": "created_at"}, Default: "-created"},
	}))
	if err != nil {
		t.Fatalf("CompileCapabilityIR: %v", err)
	}
	eff := contract.ProjectEffectiveFields(ir, "prod", nil, 60)
	raw, err := contract.BuildConsumerOpenAPI("http://127.0.0.1:4174", []contract.EffectiveContract{eff})
	if err != nil {
		t.Fatalf("BuildConsumerOpenAPI: %v", err)
	}
	s := string(raw)
	for _, want := range []string{`"min_amount"`, `"sort"`, "gte, lte", "-created"} {
		if !strings.Contains(s, want) {
			t.Fatalf("OpenAPI missing %q: %s", want, s)
		}
	}
}
