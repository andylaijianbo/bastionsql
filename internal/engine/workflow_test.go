package engine

import "testing"

func TestJSONValueEqualExactInt64(t *testing.T) {
	a, err := decodeJSONValue([]byte(`9007199254740993`))
	if err != nil {
		t.Fatal(err)
	}
	b, _ := decodeJSONValue([]byte(`9007199254740992`))
	c, _ := decodeJSONValue([]byte(`9007199254740993`))
	f, _ := decodeJSONValue([]byte(`1.0`))
	one, _ := decodeJSONValue([]byte(`1`))
	if jsonValueEqual(a, b) {
		t.Fatal("int64 values above 2^53 that differ by 1 must not compare equal")
	}
	if !jsonValueEqual(a, c) || !jsonValueEqual(f, one) {
		t.Fatal("equal numeric values must compare equal")
	}
}
