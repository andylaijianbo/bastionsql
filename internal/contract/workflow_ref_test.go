package contract

import "testing"

func TestParseWorkflowRef(t *testing.T) {
	for expr, want := range map[string]WorkflowRef{
		`const:{"a":1}`:    {Kind: RefConst, Const: []byte(`{"a":1}`)},
		"input.orderId":    {Kind: RefInput, Field: "orderId"},
		"row.total":        {Kind: RefRow, Field: "total"},
		"steps.lookup.id":  {Kind: RefStep, Step: "lookup", Field: "id"},
		"steps.lookup.a.b": {Kind: RefStep, Step: "lookup", Field: "a.b"},
		"const:{":          {},
		"input.":           {},
		"steps.lookup":     {},
		"steps..id":        {},
		"unknown.x":        {},
		"":                 {},
	} {
		got := ParseWorkflowRef(expr)
		if got.Kind != want.Kind || got.Step != want.Step || got.Field != want.Field || string(got.Const) != string(want.Const) {
			t.Errorf("ParseWorkflowRef(%q) = %+v, want %+v", expr, got, want)
		}
	}
}
