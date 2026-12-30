package guardrails

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

func TestSecurityGuardrailsEndToEnd(t *testing.T) {
	// 1. Spoofed internal parameters rejected
	for _, key := range []string{"__actor_id", "__bastion_obo_dept", "__bastion_ks_0"} {
		if err := RejectSpoofedActorParams(map[string]any{key: "evil"}); err == nil {
			t.Fatalf("expected spoofed parameter %q rejection", key)
		}
	}

	// 2. OBO row scope injection and column validation
	oboCfg := &contract.AgenticConfig{OBOEnabled: true, RowScope: &contract.RowScopeSpec{DepartmentColumn: "dept", RegionColumn: "region"}}
	scopedSQL, scopedParams, err := ApplyOBORowScope("SELECT id, dept, region FROM orders;", "postgresql", oboCfg, &OBOIdentity{AccountID: "u1", Department: "fin", Region: "us"}, map[string]any{"status": "paid"})
	if err != nil {
		t.Fatalf("ApplyOBORowScope: %v", err)
	}
	if !strings.Contains(scopedSQL, `"dept" = :__bastion_obo_dept`) || scopedParams["__bastion_obo_dept"] != "fin" || scopedParams["__bastion_obo_region"] != "us" {
		t.Fatalf("unexpected OBO SQL=%q params=%+v", scopedSQL, scopedParams)
	}

	// 3. Field deny & masking
	eff := contract.EffectiveContract{
		ExplicitFields: true,
		DeniedFields:   []string{"secret_note"},
		EffectiveFields: []contract.FieldDef{
			{Name: "id", Permission: contract.FieldAllowed},
			{Name: "email", Permission: contract.FieldMasked, Mask: "email"},
		},
	}
	if _, err := ValidateRequestedFields(eff, []string{"secret_note"}); err == nil {
		t.Fatalf("expected explicitly requested denied field rejection")
	}
	rows := []map[string]any{{"id": 1, "email": "alice@example.com", "secret_note": "top-secret"}}
	outRows, retFields, omitted, err := ApplyFieldGuardrails(rows, eff, []string{"id", "email"})
	if err != nil {
		t.Fatalf("ApplyFieldGuardrails: %v", err)
	}
	if _, hasSecret := outRows[0]["secret_note"]; hasSecret || outRows[0]["email"] == "alice@example.com" || len(retFields) != 2 || len(omitted) != 1 {
		t.Fatalf("unexpected field guardrail output: rows=%+v fields=%v omitted=%v", outRows, retFields, omitted)
	}

	// 4. Keyset cursor tamper check & SQL wrapping
	hmacKey := []byte("cursor-hmac-secret-key-0123456789")
	tok, err := EncodeKeysetCursor(hmacKey, KeysetCursor{APIID: "orders", ReleaseNo: 1, DefinitionHash: "h1", Values: []any{int64(42)}})
	if err != nil {
		t.Fatalf("EncodeKeysetCursor: %v", err)
	}
	if _, err := DecodeKeysetCursor(hmacKey, tok+"x", "orders", 1, "h1"); err == nil {
		t.Fatalf("expected tampered cursor rejection")
	}
	if _, err := DecodeKeysetCursor(hmacKey, tok, "orders", 2, "h1"); err == nil {
		t.Fatalf("expected releaseNo mismatch rejection")
	}
	cur, err := DecodeKeysetCursor(hmacKey, tok, "orders", 1, "h1")
	if err != nil {
		t.Fatalf("DecodeKeysetCursor valid: %v", err)
	}
	pgSQL, pageSize, pgParams, err := ApplyKeysetPagination("SELECT id FROM orders", "postgresql", &contract.PaginationConfig{
		Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "id", Direction: "DESC"}}, DefaultPageSize: 10, MaxPageSize: 50,
	}, cur, 100, nil)
	if err != nil || pageSize != 50 || pgParams["__bastion_ks_0"] != int64(42) || !strings.Contains(pgSQL, `ORDER BY "id" DESC`) {
		t.Fatalf("ApplyKeysetPagination = (%q, %d, %+v, %v)", pgSQL, pageSize, pgParams, err)
	}

	// 5. Byte budget truncation
	bigRows := []map[string]any{
		{"id": 1, "pad": strings.Repeat("a", 40)},
		{"id": 2, "pad": strings.Repeat("b", 40)},
	}
	raw, kept, _, trunc, err := EncodeBoundedJSON(bigRows, 75)
	if err != nil || !trunc || kept != 1 || !json.Valid(raw) {
		t.Fatalf("EncodeBoundedJSON = (kept=%d trunc=%v err=%v raw=%s)", kept, trunc, err, raw)
	}

	// 6. Loop breaker
	lb := NewLoopBreaker(nil, time.Minute, 2)
	for i := 0; i < 2; i++ {
		if err := lb.Check(context.Background(), "c1", "s1", "api1", "h1"); err != nil {
			t.Fatalf("unexpected trip on call %d: %v", i+1, err)
		}
	}
	if err := lb.Check(context.Background(), "c1", "s1", "api1", "h1"); err == nil {
		t.Fatalf("expected loop breaker to trip on 3rd identical call")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeLoopDetected {
		t.Fatalf("want %s, got %v", berr.CodeLoopDetected, err)
	}
}
