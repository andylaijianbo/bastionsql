package guardrails

import (
	"reflect"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
)

func TestApplyFieldGuardrailsIdentityProjection(t *testing.T) {
	eff := contract.EffectiveContract{EffectiveFields: []contract.FieldDef{{Name: "id", Permission: contract.FieldAllowed}, {Name: "name", Permission: contract.FieldAllowed}}}
	rows := []map[string]any{{"id": 1, "name": "a"}, {"id": 2, "name": "b"}}
	out, ret, omitted, err := ApplyFieldGuardrails(rows, eff, nil)
	if err != nil || !reflect.DeepEqual(out, rows) || !reflect.DeepEqual(ret, []string{"id", "name"}) || omitted != nil {
		t.Fatalf("out=%v ret=%v omitted=%v err=%v", out, ret, omitted, err)
	}

	// An extra column, a missing column or a mask disables the fast path.
	extra := []map[string]any{{"id": 1, "name": "a", "secret": "x"}}
	if out, _, _, _ := ApplyFieldGuardrails(extra, eff, nil); !reflect.DeepEqual(out, []map[string]any{{"id": 1, "name": "a"}}) {
		t.Fatalf("extra column must be projected away: %v", out)
	}
	missing := []map[string]any{{"id": 1, "other": 2}}
	if out, _, _, _ := ApplyFieldGuardrails(missing, eff, nil); !reflect.DeepEqual(out, []map[string]any{{"id": 1}}) {
		t.Fatalf("missing column: %v", out)
	}
	masked := eff
	masked.EffectiveFields = []contract.FieldDef{{Name: "id", Permission: contract.FieldAllowed}, {Name: "name", Permission: contract.FieldMasked}}
	if out, _, _, _ := ApplyFieldGuardrails(rows, masked, nil); out[0]["name"] != "***" {
		t.Fatalf("masked field must be redacted: %v", out)
	}
}

func TestSelectFieldsMatchesValidateRequestedFields(t *testing.T) {
	eff := contract.EffectiveContract{
		EffectiveFields: []contract.FieldDef{{Name: "id"}, {Name: "Email", Mask: "email"}},
		DeniedFields:    []string{"ssn"},
	}
	for _, req := range [][]string{nil, {"id"}, {"EMAIL", "id", "id"}, {" "}, {"ssn"}, {"nope"}} {
		want, wantErr := ValidateRequestedFields(eff, req)
		sel, err := SelectFields(eff, req)
		if (err == nil) != (wantErr == nil) || (err == nil && !reflect.DeepEqual(sel.selected, want)) {
			t.Fatalf("%q: SelectFields %v/%v, ValidateRequestedFields %v/%v", req, sel.selected, err, want, wantErr)
		}
	}
	rows := []map[string]any{{"id": 1, "Email": "lin@example.com", "ssn": "1"}}
	sel, _ := SelectFields(eff, []string{"email"})
	out, ret, omitted, err := ApplyFieldSelection(rows, eff, sel)
	wantOut, wantRet, wantOmitted, wantErr := ApplyFieldGuardrails(rows, eff, []string{"email"})
	if err != nil || wantErr != nil || !reflect.DeepEqual(out, wantOut) || !reflect.DeepEqual(ret, wantRet) || !reflect.DeepEqual(omitted, wantOmitted) {
		t.Fatalf("ApplyFieldSelection %v %v %v; ApplyFieldGuardrails %v %v %v", out, ret, omitted, wantOut, wantRet, wantOmitted)
	}
}

func BenchmarkApplyFieldGuardrails50RowsUnmasked(b *testing.B) {
	eff := contract.EffectiveContract{EffectiveFields: []contract.FieldDef{
		{Name: "id", Permission: contract.FieldAllowed}, {Name: "order_no", Permission: contract.FieldAllowed}, {Name: "total_cents", Permission: contract.FieldAllowed},
	}}
	rows := make([]map[string]any, 50)
	for i := range rows {
		rows[i] = map[string]any{"id": i + 1, "order_no": "ORD-2026-0001", "total_cents": 18900}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, _, _, err := ApplyFieldGuardrails(rows, eff, nil); err != nil {
			b.Fatal(err)
		}
	}
}
