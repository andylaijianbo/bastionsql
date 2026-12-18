package guardrails_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine/guardrails"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	"github.com/bastionsql/bastionsql/internal/store/migrations"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
)

func TestMaskingAndFieldDenied(t *testing.T) {
	eff := contract.EffectiveContract{
		EffectiveFields: []contract.FieldDef{
			{Name: "id", Permission: contract.FieldAllowed},
			{Name: "email", Permission: contract.FieldAllowed, Mask: "partial"},
			{Name: "ssn", Permission: contract.FieldMasked, Mask: "hash"},
			{Name: "secret", Permission: contract.FieldAllowed, Mask: "redact"},
		},
		DeniedFields: []string{"internal_margin"},
	}

	rows := []map[string]any{
		{"id": "1", "email": "lin.wei@acme.example", "ssn": "123-45-6789", "secret": "xyz", "internal_margin": 0.4},
	}

	out, ret, omitted, err := guardrails.ApplyFieldGuardrails(rows, eff, nil)
	if err != nil {
		t.Fatalf("ApplyFieldGuardrails failed: %v", err)
	}
	if _, leaked := out[0]["internal_margin"]; leaked {
		t.Fatal("Denied field internal_margin leaked")
	}
	if out[0]["email"] != "l***@acme.example" || out[0]["secret"] != "***" || !strings.HasPrefix(out[0]["ssn"].(string), "sha256:") {
		t.Fatalf("unexpected masking output: %#v", out[0])
	}
	if len(ret) != 4 || len(omitted) != 1 || omitted[0] != "internal_margin" {
		t.Fatalf("unexpected metadata: ret=%v omitted=%v", ret, omitted)
	}

	// Explicit request of denied field must fail with BASTION_FIELD_DENIED
	if _, _, _, err := guardrails.ApplyFieldGuardrails(rows, eff, []string{"id", "internal_margin"}); err == nil {
		t.Fatal("expected BASTION_FIELD_DENIED")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeFieldDenied {
		t.Fatalf("expected BASTION_FIELD_DENIED, got %v", err)
	}
}

func TestKeysetCursorHMACAndByteBudgetAndLoopBreaker(t *testing.T) {
	key := []byte("cursor-hmac-secret-32-bytes-len!")
	tok, err := guardrails.EncodeKeysetCursor(key, guardrails.KeysetCursor{
		APIID:          "commerce-orders",
		ReleaseNo:      1,
		DefinitionHash: "sha256:abc",
		Values:         []any{"ord-1003"},
	})
	if err != nil {
		t.Fatalf("EncodeKeysetCursor: %v", err)
	}
	cur, err := guardrails.DecodeKeysetCursor(key, tok, "commerce-orders", 1, "sha256:abc")
	if err != nil || cur.Values[0] != "ord-1003" {
		t.Fatalf("DecodeKeysetCursor failed: cur=%#v err=%v", cur, err)
	}
	// Version mismatch rejected
	if _, err := guardrails.DecodeKeysetCursor(key, tok, "commerce-orders", 2, "sha256:abc"); err == nil {
		t.Fatal("expected version mismatch rejection")
	}

	// Byte budget trimming
	bigRows := []map[string]any{
		{"id": "1", "payload": strings.Repeat("a", 50)},
		{"id": "2", "payload": strings.Repeat("b", 50)},
	}
	_, kept, byteLen, truncated, err := guardrails.EncodeBoundedJSON(bigRows, 80)
	if err != nil || !truncated || kept != 1 || byteLen > 80 {
		t.Fatalf("expected trimmed to 1 row <= 80 bytes, got kept=%d bytes=%d trunc=%v err=%v", kept, byteLen, truncated, err)
	}

	// Loop breaker
	lb := guardrails.NewLoopBreaker(nil, 30*time.Second, 2)
	ctx := context.Background()
	if err := lb.Check(ctx, "c1", "sess-1", "api-1", "h1"); err != nil {
		t.Fatalf("hit 1 failed: %v", err)
	}
	if err := lb.Check(ctx, "c1", "sess-1", "api-1", "h1"); err != nil {
		t.Fatalf("hit 2 failed: %v", err)
	}
	err = lb.Check(ctx, "c1", "sess-1", "api-1", "h1")
	if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeLoopDetected {
		t.Fatalf("expected BASTION_LOOP_DETECTED on 3rd identical hit, got %v", err)
	}
}

func TestOBOResolutionAndRowScope(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("obo-test-secret-32-bytes-minimum"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("obo-hmac-key-32-bytes-minimum!!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	_ = st.UpsertAccount(ctx, store.AccountRecord{
		ID:         "alice",
		Name:       "Alice",
		Roles:      []string{"developer-owner"},
		Department: "sales",
		Region:     "cn-east",
		Status:     "active",
	})
	rawTok := "bsql_a_alice_secret_token"
	_ = st.CreateAuthorToken(ctx, store.AuthorTokenRecord{
		ID:        "tok-alice",
		AccountID: "alice",
		Name:      "Alice Token",
		Prefix:    "bsql_a_alice",
		TokenHash: hash.SHA256Hex([]byte(rawTok)),
	})

	cfg := &contract.AgenticConfig{
		OBOEnabled:  true,
		OBORequired: true,
		RowScope:    &contract.RowScopeSpec{DepartmentColumn: "department", RegionColumn: "region"},
	}

	// Missing token -> 401 BASTION_OBO_REQUIRED
	if _, err := guardrails.ResolveOBOWithOIDC(ctx, st, cfg, "", nil); err == nil {
		t.Fatal("expected BASTION_OBO_REQUIRED when token missing")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeOBORequired {
		t.Fatalf("expected BASTION_OBO_REQUIRED, got %v", err)
	}

	// Spoofed __actor_ param rejected
	if err := guardrails.RejectSpoofedActorParams(map[string]any{"__actor_department": "finance"}); err == nil {
		t.Fatal("expected spoofed __actor_ rejection")
	}

	// Valid Alice token wraps SQL with department & region params
	obo, err := guardrails.ResolveOBOWithOIDC(ctx, st, cfg, rawTok, nil)
	if err != nil {
		t.Fatalf("ResolveOBO Alice failed: %v", err)
	}
	wrapped, params, err := guardrails.ApplyOBORowScope("SELECT * FROM orders", "postgresql", cfg, obo, map[string]any{})
	if err != nil {
		t.Fatalf("ApplyOBORowScope failed: %v", err)
	}
	if !strings.Contains(wrapped, `"department" = :__bastion_obo_dept`) || params["__bastion_obo_region"] != "cn-east" {
		t.Fatalf("unexpected OBO SQL/params: %s | %#v", wrapped, params)
	}
}
