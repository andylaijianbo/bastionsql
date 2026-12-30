package guardrails_test

import (
	"encoding/json"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
)

func TestKeysetCursorRejectsInt64WrapAround(t *testing.T) {
	key := []byte("keyset-test-hmac-key-0123456789abcdef")
	// NUMERIC value 2^63 (9223372036854775808) is a valid sort key value that
	// overflows int64. Decoding must not wrap it to math.MinInt64 (-2^63).
	tok, err := guardrails.EncodeKeysetCursor(key, guardrails.KeysetCursor{
		APIID: "orders", Environment: "prod", ReleaseNo: 1, DefinitionHash: "h1",
		Values: []any{json.RawMessage("9223372036854775808")},
	})
	if err != nil {
		t.Fatalf("EncodeKeysetCursor: %v", err)
	}
	cur, err := guardrails.DecodeKeysetCursor(key, tok, "orders", 1, "h1")
	if err != nil {
		t.Fatalf("DecodeKeysetCursor: %v", err)
	}
	if iv, ok := cur.Values[0].(int64); ok {
		t.Fatalf("2^63 sort key wrapped to int64 %d", iv)
	}

	// Normal int64 extremes still round-trip as exact int64.
	tokMax, err := guardrails.EncodeKeysetCursor(key, guardrails.KeysetCursor{
		APIID: "orders", Environment: "prod", ReleaseNo: 1, DefinitionHash: "h1",
		Values: []any{int64(9223372036854775807), int64(-9223372036854775808)},
	})
	if err != nil {
		t.Fatalf("EncodeKeysetCursor max: %v", err)
	}
	curMax, err := guardrails.DecodeKeysetCursor(key, tokMax, "orders", 1, "h1")
	if err != nil {
		t.Fatalf("DecodeKeysetCursor max: %v", err)
	}
	if curMax.Values[0] != int64(9223372036854775807) || curMax.Values[1] != int64(-9223372036854775808) {
		t.Fatalf("int64 extremes changed on round-trip: %#v", curMax.Values)
	}
}
