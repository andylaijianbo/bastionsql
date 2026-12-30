package contract_test

import (
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

func keysetDef(pg *contract.PaginationConfig) contract.APIDefinition {
	return contract.APIDefinition{
		API: contract.APIMeta{
			ID: "orders-keyset", Name: "Orders keyset", Kind: contract.KindSQLRead,
			Method: "GET", Path: "/v1/orders-keyset", DataSource: "ds", Pagination: pg,
		},
		SQL: "SELECT id, created_at, status FROM orders",
	}
}

func TestCompileKeysetPaginationValidatesOrderByAndDirections(t *testing.T) {
	cases := map[string]struct {
		pg   *contract.PaginationConfig
		want string
	}{
		"empty orderBy": {
			pg:   &contract.PaginationConfig{Mode: "keyset"},
			want: "keyset pagination requires at least one orderBy column",
		},
		"duplicate orderBy case-insensitive": {
			pg:   &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "created_at"}, {Column: "CREATED_AT"}}},
			want: "duplicate pagination.orderBy column",
		},
		"invalid orderBy identifier": {
			pg:   &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "created_at; DROP TABLE orders"}}},
			want: "pagination.orderBy[0].column",
		},
		"bad direction": {
			pg:   &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "id", Direction: "sideways"}}},
			want: "invalid direction",
		},
		"invalid keyColumns identifier": {
			pg:   &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "id"}}, KeyColumns: []string{"bad-name"}},
			want: "pagination.keyColumns",
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := contract.CompileCapabilityIR("orders-keyset", keysetDef(tc.pg))
			be, ok := berr.AsBastionError(err)
			if !ok || be.Code != berr.CodeValidationFailed {
				t.Fatalf("expected BASTION_VALIDATION_FAILED, got %v", err)
			}
			if !strings.Contains(be.Message, tc.want) {
				t.Fatalf("expected error containing %q, got %q", tc.want, be.Message)
			}
		})
	}

	for _, dir := range []string{"", "asc", "ASC", "desc", "DESC"} {
		if _, err := contract.CompileCapabilityIR("orders-keyset", keysetDef(&contract.PaginationConfig{
			Mode: "KEYSET", OrderBy: []contract.OrderBySpec{{Column: "id", Direction: dir}},
		})); err != nil {
			t.Fatalf("direction %q should be accepted: %v", dir, err)
		}
	}
}

func TestCompileKeysetPaginationClonesAndDeduplicatesKeyColumns(t *testing.T) {
	pg := &contract.PaginationConfig{
		Mode:       "keyset",
		OrderBy:    []contract.OrderBySpec{{Column: "created_at", Direction: "DESC"}},
		KeyColumns: []string{" tenant_id ", "tenant_id", "ID", "id"},
	}
	ir, err := contract.CompileCapabilityIR("orders-keyset", keysetDef(pg))
	if err != nil {
		t.Fatalf("CompileCapabilityIR: %v", err)
	}
	if len(ir.Pagination.KeyColumns) != 2 || ir.Pagination.KeyColumns[0] != "tenant_id" || ir.Pagination.KeyColumns[1] != "ID" {
		t.Fatalf("expected trimmed, case-insensitively deduplicated KeyColumns [tenant_id ID], got %#v", ir.Pagination.KeyColumns)
	}
	// The authored slice and the compiled slice must not share backing memory.
	ir.Pagination.KeyColumns[0] = "mutated"
	ir.Pagination.OrderBy[0].Direction = "ASC"
	if pg.KeyColumns[0] != " tenant_id " || pg.OrderBy[0].Direction != "DESC" {
		t.Fatalf("compiled pagination mutated input config: %#v", pg)
	}
}
