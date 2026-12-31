package engine

import (
	"context"
	"database/sql"
	"fmt"
	"regexp"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	_ "modernc.org/sqlite"
)

func keysetTestEff(fields ...contract.FieldDef) contract.EffectiveContract {
	if fields == nil {
		fields = []contract.FieldDef{
			{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed},
			{Name: "created_at", Type: "TEXT", Permission: contract.FieldAllowed},
		}
	}
	return contract.EffectiveContract{EffectiveFields: fields, ExplicitFields: true}
}

func TestFinalizeResponseKeysetNullSortValueEmitsCursor(t *testing.T) {
	svc := &ExecutionService{paramKey: []byte("test-param-hash-key-0123456789")}
	pg := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "created_at", Direction: "DESC"}}}
	outcome := executor.ExecutionOutcome{
		Rows:      []map[string]any{{"id": int64(1), "created_at": "2026-12-30"}, {"id": int64(2), "created_at": nil}},
		Truncated: true,
	}
	resp, err := svc.finalizeResponse(outcome, keysetTestEff(), nil, 0, pg, &store.ReleaseRecord{ReleaseNo: 1}, "orders", "prod", "trace", false)
	if err != nil {
		t.Fatalf("expected null boundary sort value to emit a cursor, got %v", err)
	}
	cur, err := guardrails.DecodeKeysetCursor(svc.paramKey, resp.Meta.NextCursor, "orders", 1, "")
	if err != nil || len(cur.Values) != 1 || cur.Values[0] != nil {
		t.Fatalf("decoded cursor = (%+v, %v), want single nil sort value", cur, err)
	}
}

func TestFinalizeResponseKeysetMaskedOrDeniedEffectiveColumnReturnsError(t *testing.T) {
	svc := &ExecutionService{paramKey: []byte("test-param-hash-key-0123456789")}
	outcome := executor.ExecutionOutcome{
		Rows:      []map[string]any{{"id": int64(1), "created_at": "2026-12-30"}, {"id": int64(2), "created_at": "2026-12-29"}},
		Truncated: true,
	}
	rel := &store.ReleaseRecord{ReleaseNo: 1}

	// Masked orderBy column.
	pg := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "created_at", Direction: "DESC"}}}
	maskedEff := keysetTestEff(
		contract.FieldDef{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed},
		contract.FieldDef{Name: "created_at", Type: "TEXT", Permission: contract.FieldMasked, Mask: "redact"},
	)
	if _, err := svc.finalizeResponse(outcome, maskedEff, nil, 0, pg, rel, "orders", "prod", "trace", false); err == nil {
		t.Fatal("expected error when orderBy column is masked")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeValidationFailed {
		t.Fatalf("expected BASTION_VALIDATION_FAILED for masked orderBy, got %v", err)
	}

	// Masked KeyColumns tie-breaker while OrderBy itself is unmasked.
	pgKeys := &contract.PaginationConfig{
		Mode:       "keyset",
		OrderBy:    []contract.OrderBySpec{{Column: "created_at", Direction: "DESC"}},
		KeyColumns: []string{"id"},
	}
	maskedKeyEff := keysetTestEff(
		contract.FieldDef{Name: "id", Type: "INTEGER", Permission: contract.FieldMasked, Mask: "redact"},
		contract.FieldDef{Name: "created_at", Type: "TEXT", Permission: contract.FieldAllowed},
	)
	if _, err := svc.finalizeResponse(outcome, maskedKeyEff, nil, 0, pgKeys, rel, "orders", "prod", "trace", false); err == nil {
		t.Fatal("expected error when KeyColumns tie-breaker is masked")
	}

	// Denied KeyColumns tie-breaker in non-explicit fields mode.
	deniedEff := contract.EffectiveContract{DeniedFields: []string{"ID"}}
	if _, err := svc.finalizeResponse(outcome, deniedEff, nil, 0, pgKeys, rel, "orders", "prod", "trace", false); err == nil {
		t.Fatal("expected error when KeyColumns tie-breaker is denied")
	}
}

func TestFinalizeResponseKeysetEmptyByteBudgetPageReturnsError(t *testing.T) {
	svc := &ExecutionService{paramKey: []byte("test-param-hash-key-0123456789")}
	pg := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "id"}}}
	outcome := executor.ExecutionOutcome{
		Rows: []map[string]any{{"id": int64(1), "created_at": strings.Repeat("x", 500)}},
	}
	_, err := svc.finalizeResponse(outcome, keysetTestEff(), nil, 50, pg, &store.ReleaseRecord{ReleaseNo: 1}, "orders", "prod", "trace", false)
	be, ok := berr.AsBastionError(err)
	if !ok || be.Code != berr.CodeExecutionFailed {
		t.Fatalf("expected BASTION_EXECUTION_FAILED when byte budget keeps zero rows, got %v", err)
	}
}

func TestFinalizeResponseKeysetCursorIncludesKeyColumns(t *testing.T) {
	svc := &ExecutionService{paramKey: []byte("test-param-hash-key-0123456789")}
	pg := &contract.PaginationConfig{
		Mode:       "keyset",
		OrderBy:    []contract.OrderBySpec{{Column: "created_at", Direction: "DESC"}},
		KeyColumns: []string{"id"},
	}
	outcome := executor.ExecutionOutcome{
		Rows:      []map[string]any{{"id": int64(3), "created_at": "2026-12-30"}, {"id": int64(4), "created_at": "2026-12-30"}},
		Truncated: true,
	}
	resp, err := svc.finalizeResponse(outcome, keysetTestEff(), nil, 0, pg, &store.ReleaseRecord{ReleaseNo: 1}, "orders", "prod", "trace", false)
	if err != nil {
		t.Fatalf("finalizeResponse: %v", err)
	}
	cur, err := guardrails.DecodeKeysetCursor(svc.paramKey, resp.Meta.NextCursor, "orders", 1, "")
	if err != nil {
		t.Fatalf("DecodeKeysetCursor: %v", err)
	}
	if len(cur.Values) != 2 || cur.Values[0] != "2026-12-30" || cur.Values[1] != int64(4) {
		t.Fatalf("expected cursor values [2026-12-30 4], got %#v", cur.Values)
	}
}

func TestKeysetPaginationWithTiesSQLiteEndToEnd(t *testing.T) {
	ctx := context.Background()
	db, err := sql.Open("sqlite", "file:keyset_ties_e2e?mode=memory&cache=shared")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer func() { _ = db.Close() }()
	db.SetMaxOpenConns(1)

	if _, err := db.ExecContext(ctx, `CREATE TABLE orders (id INTEGER PRIMARY KEY, created_at TEXT NOT NULL, payload TEXT NOT NULL)`); err != nil {
		t.Fatalf("create table: %v", err)
	}
	// Several rows share each created_at so non-unique sort keys straddle page boundaries.
	stamps := []string{"2026-12-01", "2026-12-01", "2026-12-01", "2026-12-02", "2026-12-02", "2026-12-03", "2026-12-03", "2026-12-03", "2026-12-04", "2026-12-05"}
	for i, day := range stamps {
		if _, err := db.ExecContext(ctx, `INSERT INTO orders (id, created_at, payload) VALUES (?, ?, ?)`, i+1, day, fmt.Sprintf("row-%d", i)); err != nil {
			t.Fatalf("insert %d: %v", i, err)
		}
	}

	svc := &ExecutionService{paramKey: []byte("test-keyset-ties-hmac-0123456789")}
	rel := &store.ReleaseRecord{ReleaseNo: 1, DefinitionHash: "ties-h1"}
	pg := &contract.PaginationConfig{
		Mode:            "keyset",
		OrderBy:         []contract.OrderBySpec{{Column: "created_at", Direction: "DESC"}},
		KeyColumns:      []string{"id"},
		DefaultPageSize: 3,
	}
	eff := contract.EffectiveContract{
		EffectiveFields: []contract.FieldDef{
			{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed},
			{Name: "created_at", Type: "TEXT", Permission: contract.FieldAllowed},
			{Name: "payload", Type: "TEXT", Permission: contract.FieldAllowed},
		},
		ExplicitFields: true,
	}
	wantIDs := []int64{10, 9, 6, 7, 8, 4, 5, 1, 2, 3}
	var gotIDs []int64
	cursorToken := ""
	const pageSize = 3
	for page := 0; page < 20; page++ {
		var cur *guardrails.KeysetCursor
		if cursorToken != "" {
			cur, err = guardrails.DecodeKeysetCursor(svc.paramKey, cursorToken, "orders", 1, "ties-h1")
			if err != nil {
				t.Fatalf("page %d DecodeKeysetCursor: %v", page+1, err)
			}
		}
		// Over-fetch by 1 row so the executor marks Truncated when more rows remain.
		wrappedSQL, _, params, err := guardrails.ApplyKeysetPagination("SELECT id, created_at, payload FROM orders", "sqlite", pg, cur, pageSize, nil)
		if err != nil {
			t.Fatalf("page %d ApplyKeysetPagination: %v", page+1, err)
		}
		wrappedSQL += " LIMIT 4"
		rows, err := querySQLiteMaps(ctx, db, wrappedSQL, params)
		if err != nil {
			t.Fatalf("page %d query: %v", page+1, err)
		}
		truncated := len(rows) > pageSize
		if truncated {
			rows = rows[:pageSize]
		}
		resp, err := svc.finalizeResponse(executor.ExecutionOutcome{Rows: rows, RowCount: len(rows), Truncated: truncated}, eff, nil, 0, pg, rel, "orders", "prod", "trace", false)
		if err != nil {
			t.Fatalf("page %d finalizeResponse: %v", page+1, err)
		}
		for _, row := range resp.Data {
			gotIDs = append(gotIDs, row["id"].(int64))
		}
		if !resp.Meta.Truncated {
			if resp.Meta.NextCursor != "" {
				t.Fatalf("final page emitted NextCursor unexpectedly")
			}
			break
		}
		if resp.Meta.NextCursor == "" {
			t.Fatalf("page %d reported Truncated=true with empty NextCursor", page+1)
		}
		cursorToken = resp.Meta.NextCursor
	}

	if len(gotIDs) != len(wantIDs) {
		t.Fatalf("expected %d distinct rows across pages, got %d: %v", len(wantIDs), len(gotIDs), gotIDs)
	}
	for i := range wantIDs {
		if gotIDs[i] != wantIDs[i] {
			t.Fatalf("page sequence mismatch at %d: got %v, want %v", i, gotIDs, wantIDs)
		}
	}
}

var keysetParamRe = regexp.MustCompile(`:__bastion_ks_\d+`)

func querySQLiteMaps(ctx context.Context, db *sql.DB, query string, params map[string]any) ([]map[string]any, error) {
	var args []any
	boundSQL := keysetParamRe.ReplaceAllStringFunc(query, func(match string) string {
		key := strings.TrimPrefix(match, ":")
		args = append(args, params[key])
		return "?"
	})
	rows, err := db.QueryContext(ctx, boundSQL, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	var out []map[string]any
	for rows.Next() {
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		m := make(map[string]any, len(cols))
		for i, c := range cols {
			if b, ok := vals[i].([]byte); ok {
				m[c] = string(b)
			} else {
				m[c] = vals[i]
			}
		}
		out = append(out, m)
	}
	return out, rows.Err()
}
