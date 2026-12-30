package guardrails

import (
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
)

func BenchmarkApplyFieldGuardrails50Rows(b *testing.B) {
	eff := contract.EffectiveContract{
		EffectiveFields: []contract.FieldDef{
			{Name: "id", Permission: contract.FieldAllowed},
			{Name: "order_no", Permission: contract.FieldAllowed},
			{Name: "customer_email", Permission: contract.FieldMasked, Mask: "email"},
			{Name: "phone", Permission: contract.FieldMasked, Mask: "phone"},
			{Name: "total_cents", Permission: contract.FieldAllowed},
		},
		DeniedFields: []string{"ssn_last4", "internal_secret"},
	}

	rows := make([]map[string]any, 50)
	for i := range rows {
		rows[i] = map[string]any{
			"id":              i + 1,
			"order_no":        "ORD-2026-0001",
			"customer_email":  "lin.mei@example.com",
			"phone":           "+86-13800138001",
			"total_cents":     18900,
			"ssn_last4":       "4812",
			"internal_secret": "do-not-leak",
		}
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, _, _, err := ApplyFieldGuardrails(rows, eff, nil); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkKeysetCursorSignVerify(b *testing.B) {
	key := []byte("bench-cursor-hmac-key-0123456789")
	cursor := KeysetCursor{
		APIID:          "commerce-orders",
		ReleaseNo:      1,
		DefinitionHash: "sha256:abc123",
		Values:         []any{103},
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		tok, err := EncodeKeysetCursor(key, cursor)
		if err != nil {
			b.Fatal(err)
		}
		if _, err := DecodeKeysetCursor(key, tok, "commerce-orders", 1, "sha256:abc123"); err != nil {
			b.Fatal(err)
		}
	}
}
