package cli

import (
	"encoding/json"
	"testing"
)

func TestParseParamsFlag(t *testing.T) {
	got, err := parseParamsFlag(`{"id": 9007199254740993, "rate": 0.1}`)
	if err != nil {
		t.Fatal(err)
	}
	if got["id"] != json.Number("9007199254740993") || got["rate"] != json.Number("0.1") {
		t.Fatalf("numbers lost precision: %#v", got)
	}
	if got, err := parseParamsFlag("  "); err != nil || len(got) != 0 {
		t.Fatalf("empty value = %v, %v; want no parameters", got, err)
	}
	for _, bad := range []string{"null", "[1]", "{", `"x"`, `{"id":1} {"id":2}`, `{"id":1}}`} {
		if _, err := parseParamsFlag(bad); err == nil {
			t.Errorf("parseParamsFlag(%q) accepted a non-object", bad)
		}
	}
}
