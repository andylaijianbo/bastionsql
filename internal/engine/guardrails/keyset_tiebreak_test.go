package guardrails_test

import (
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
)

func TestEffectiveKeysetOrderByAppendsKeyColumns(t *testing.T) {
	cfg := &contract.PaginationConfig{
		Mode:       "keyset",
		OrderBy:    []contract.OrderBySpec{{Column: "created_at", Direction: "DESC"}},
		KeyColumns: []string{" ", "ID", "created_at", "id"},
	}
	eff := guardrails.EffectiveKeysetOrderBy(cfg)
	if len(eff) != 2 || eff[0].Column != "created_at" || eff[0].Direction != "DESC" || eff[1].Column != "ID" || eff[1].Direction != "ASC" {
		t.Fatalf("unexpected EffectiveKeysetOrderBy: %#v", eff)
	}
}

func TestApplyKeysetPaginationWithKeyColumnsSQLAndCursor(t *testing.T) {
	cfg := &contract.PaginationConfig{
		Mode:       "keyset",
		OrderBy:    []contract.OrderBySpec{{Column: "created_at", Direction: "DESC"}},
		KeyColumns: []string{"id"},
	}
	sql1, _, params1, err := guardrails.ApplyKeysetPagination("SELECT id, created_at FROM orders", "sqlite", cfg, nil, 2, nil)
	if err != nil {
		t.Fatalf("ApplyKeysetPagination page 1: %v", err)
	}
	if !strings.Contains(sql1, `ORDER BY "created_at" DESC, "id" ASC`) {
		t.Fatalf("expected key tie-breaker in ORDER BY, got: %s", sql1)
	}
	if len(params1) != 0 {
		t.Fatalf("page 1 without cursor must not bind cursor params: %#v", params1)
	}

	lastRow := map[string]any{"created_at": "2026-12-30T00:00:00Z", "ID": int64(7)}
	vals, ok := guardrails.ExtractNextCursorValues(lastRow, cfg)
	if !ok || len(vals) != 2 || vals[1] != int64(7) {
		t.Fatalf("ExtractNextCursorValues with case-differing driver key = (%#v, %v)", vals, ok)
	}
	if _, _, _, err := guardrails.ApplyKeysetPagination("SELECT id FROM orders", "sqlite", cfg, &guardrails.KeysetCursor{Values: vals[:1]}, 2, nil); err == nil || !strings.Contains(err.Error(), "Cursor tuple arity mismatch") {
		t.Fatalf("expected arity mismatch for 1-value cursor against 2-column effective order, got %v", err)
	}
	// A NULL sort value is a position like any other: it compares with IS NULL
	// and is not bound as a parameter.
	nullSQL, _, nullParams, err := guardrails.ApplyKeysetPagination("SELECT id FROM orders", "sqlite", cfg, &guardrails.KeysetCursor{Values: []any{int64(3), nil}}, 2, nil)
	if err != nil || !strings.Contains(nullSQL, `"created_at" = :__bastion_ks_0 AND "id" IS NOT NULL`) {
		t.Fatalf("NULL tie-breaker cursor value: sql=%s err=%v", nullSQL, err)
	}
	if _, bound := nullParams["__bastion_ks_1"]; bound {
		t.Fatalf("NULL cursor value must not be bound: %#v", nullParams)
	}
	key := []byte("keyset-tiebreak-hmac-key-0123456789")
	tok, err := guardrails.EncodeKeysetCursor(key, guardrails.KeysetCursor{APIID: "orders", ReleaseNo: 1, DefinitionHash: "h1", Values: vals})
	if err != nil {
		t.Fatalf("EncodeKeysetCursor: %v", err)
	}
	cur, err := guardrails.DecodeKeysetCursor(key, tok, "orders", 1, "h1")
	if err != nil {
		t.Fatalf("DecodeKeysetCursor: %v", err)
	}
	sql2, _, params2, err := guardrails.ApplyKeysetPagination("SELECT id, created_at FROM orders", "sqlite", cfg, cur, 2, nil)
	if err != nil {
		t.Fatalf("ApplyKeysetPagination page 2: %v", err)
	}
	// SQLite compares the RFC 3339 cursor timestamp as an instant, not as text.
	if !strings.Contains(sql2, `(julianday("created_at") < julianday(:__bastion_ks_0) OR "created_at" IS NULL)`) || !strings.Contains(sql2, `julianday("created_at") = julianday(:__bastion_ks_0) AND "id" > :__bastion_ks_1`) {
		t.Fatalf("expected disjunctive keyset tuple predicate comparing id as second element, got: %s", sql2)
	}
	if params2["__bastion_ks_0"] != "2026-12-30T00:00:00Z" || params2["__bastion_ks_1"] != int64(7) {
		t.Fatalf("expected decoded cursor values bound as params, got: %#v", params2)
	}

	// Missing tie-breaker value on the row cannot produce a cursor.
	if _, ok := guardrails.ExtractNextCursorValues(map[string]any{"created_at": "2026-12-30T00:00:00Z"}, cfg); ok {
		t.Fatal("expected ExtractNextCursorValues to fail when KeyColumns value is missing")
	}
}
