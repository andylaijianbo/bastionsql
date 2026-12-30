package mcptransport

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestToolHandlerKeepsLargeIntegersExact(t *testing.T) {
	var got map[string]any
	h := SharedToolHandler(false, func(_ context.Context, args map[string]any) map[string]any {
		got = args
		return ToolOK(map[string]any{})
	})
	raw := json.RawMessage(`{"id": 9007199254740993, "n": 42, "f": 1.5, "nested": {"big": -9007199254740995, "list": [9223372036854775807, 7]}}`)
	if _, err := h(context.Background(), &mcp.CallToolRequest{Params: &mcp.CallToolParamsRaw{Arguments: raw}}); err != nil {
		t.Fatal(err)
	}
	if v, ok := got["id"].(json.Number); !ok || v.String() != "9007199254740993" {
		t.Fatalf("id = %#v, want exact json.Number", got["id"])
	}
	// Values a float64 holds exactly keep json.Unmarshal's float64 type.
	if v, ok := got["n"].(float64); !ok || v != 42 {
		t.Fatalf("n = %#v, want float64 42", got["n"])
	}
	if v, ok := got["f"].(float64); !ok || v != 1.5 {
		t.Fatalf("f = %#v, want float64 1.5", got["f"])
	}
	nested := got["nested"].(map[string]any)
	if v, ok := nested["big"].(json.Number); !ok || v.String() != "-9007199254740995" {
		t.Fatalf("nested.big = %#v", nested["big"])
	}
	list := nested["list"].([]any)
	if v, ok := list[0].(json.Number); !ok || v.String() != "9223372036854775807" {
		t.Fatalf("list[0] = %#v", list[0])
	}
	if v, ok := list[1].(float64); !ok || v != 7 {
		t.Fatalf("list[1] = %#v", list[1])
	}
}

func TestDecodeToolArgumentsRejectsNonObjects(t *testing.T) {
	for _, raw := range []string{`[1]`, `"x"`, `{"a":1} {"b":2}`, `{"a":1} x`, `{`} {
		if _, err := DecodeToolArguments(json.RawMessage(raw)); err == nil {
			t.Errorf("DecodeToolArguments(%s) succeeded, want error", raw)
		}
	}
	if args, err := DecodeToolArguments(nil); err != nil || args == nil || len(args) != 0 {
		t.Fatalf("empty arguments = %v, %v; want empty map", args, err)
	}
	if _, err := DecodeToolArguments(json.RawMessage(`{"a":1}  `)); err != nil {
		t.Fatalf("trailing whitespace must be accepted: %v", err)
	}
}
