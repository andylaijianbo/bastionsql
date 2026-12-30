package contract

import (
	"encoding/json"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
)

func TestBuildPostmanCollectionPlacesPostBodyParamsInBody(t *testing.T) {
	ir := &CapabilityIR{
		APIID:  "create-order",
		Name:   "Create Order",
		Kind:   KindSQLWrite,
		Method: "POST",
		Path:   "/orders/:tenantId",
		Params: []params.ParamDef{
			{Name: "tenantId", Type: "STRING", Source: "path"},
			{Name: "amount", Type: "NUMBER"},
			{Name: "currency", Type: "STRING", Example: "USD"},
		},
	}
	raw, err := BuildPostmanCollection("https://api.example.com", []EffectiveContract{{IR: ir, Environment: "prod"}})
	if err != nil {
		t.Fatalf("BuildPostmanCollection: %v", err)
	}
	var doc struct {
		Item []struct {
			Request struct {
				URL struct {
					Query []map[string]any `json:"query"`
				} `json:"url"`
				Body struct {
					Raw string `json:"raw"`
				} `json:"body"`
			} `json:"request"`
		} `json:"item"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal postman: %v", err)
	}
	if len(doc.Item) != 1 {
		t.Fatalf("expected 1 item, got %d", len(doc.Item))
	}
	for _, q := range doc.Item[0].Request.URL.Query {
		if q["key"] == "amount" || q["key"] == "currency" {
			t.Fatalf("expected body param %q NOT in query string, got query=%v", q["key"], doc.Item[0].Request.URL.Query)
		}
	}
	if doc.Item[0].Request.Body.Raw == "" {
		t.Fatal("expected POST body sample to contain defaulted body parameters")
	}
}
