package contract_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
)

func TestCapabilityIRAndConsumerScopedOpenAPI31(t *testing.T) {
	ordersDef := contract.APIDefinition{
		API: contract.APIMeta{
			ID:         "commerce-orders",
			Name:       "Commerce Orders",
			Kind:       contract.KindSQLRead,
			Method:     "GET",
			Path:       "/v1/orders",
			DataSource: "demo-commerce",
		},
		SQL:    "SELECT order_id, status, amount, internal_margin FROM orders WHERE status = :status",
		Params: []params.ParamDef{{Name: "status", Type: "TEXT", Source: "Query", Required: true}},
		Fields: []contract.FieldDef{
			{Name: "order_id", Type: "TEXT", Permission: contract.FieldAllowed},
			{Name: "status", Type: "TEXT", Permission: contract.FieldAllowed},
			{Name: "amount", Type: "NUMERIC", Permission: contract.FieldAllowed},
			{Name: "internal_margin", Type: "NUMERIC", Permission: contract.FieldDenied},
		},
	}

	ir, err := contract.CompileCapabilityIR("commerce-orders", ordersDef)
	if err != nil {
		t.Fatalf("CompileCapabilityIR failed: %v", err)
	}
	if ir.ToolName != "commerce_orders" {
		t.Fatalf("expected toolName commerce_orders, got %q", ir.ToolName)
	}

	// Even if binding lists internal_margin, Denied field must be stripped!
	eff := contract.ProjectEffectiveFields(ir, "prod", []string{"order_id", "status", "internal_margin"}, 120)
	if len(eff.EffectiveFields) != 2 {
		t.Fatalf("expected 2 effective fields, got %#v", eff.EffectiveFields)
	}

	raw, err := contract.BuildConsumerOpenAPI("http://127.0.0.1:4174", []contract.EffectiveContract{eff})
	if err != nil {
		t.Fatalf("BuildConsumerOpenAPI failed: %v", err)
	}

	s := string(raw)
	if !strings.Contains(s, `"/v1/orders"`) {
		t.Fatalf("expected /v1/orders in OpenAPI")
	}
	if strings.Contains(s, "internal_margin") || strings.Contains(s, `"amount"`) || strings.Contains(s, "/v1/customers") {
		t.Fatalf("OpenAPI leaked denied/unauthorized fields or paths: %s", s)
	}

	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if parsed["openapi"] != "3.1.0" {
		t.Fatalf("expected openapi 3.1.0, got %v", parsed["openapi"])
	}
}

func TestConsumerWriteHeaders(t *testing.T) {
	raw, err := contract.BuildConsumerOpenAPI("https://example.org", []contract.EffectiveContract{
		{IR: &contract.CapabilityIR{Path: "/orders", Method: "GET", Kind: contract.KindSQLRead, ToolName: "read"}},
		{IR: &contract.CapabilityIR{Path: "/orders", Method: "POST", Kind: contract.KindSQLWrite, ToolName: "write"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]map[string]struct {
			Parameters []struct {
				Name, In string
				Required bool
			}
		}
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"get", "post"} {
		headers := map[string]bool{}
		for _, p := range doc.Paths["/orders"][method].Parameters {
			if p.In == "header" {
				headers[p.Name] = p.Required
			}
		}
		ticketRequired, hasTicket := headers["X-Approval-Ticket"]
		idemRequired, hasIdem := headers["Idempotency-Key"]
		write := method == "post"
		if hasTicket != write || ticketRequired || hasIdem != write || idemRequired != write {
			t.Errorf("%s headers: %v", method, headers)
		}
	}
}
