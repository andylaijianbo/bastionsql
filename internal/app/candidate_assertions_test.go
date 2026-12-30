package app_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/config"
	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

func TestCandidateBusinessAssertions(t *testing.T) {
	rt, _ := buildSeededTestApp(t, config.RoleAll, "file:"+t.Name()+"?mode=memory&cache=shared")
	ctx := context.Background()
	author, err := rt.Store.GetAccount(ctx, "author")
	if err != nil {
		t.Fatal(err)
	}
	propose := func(def contract.APIDefinition, cases ...governance.AcceptanceCase) []governance.AcceptanceCaseResult {
		t.Helper()
		_, risk, err := rt.Governance.ProposeCandidate(ctx, author, governance.ViaHTTP, def.API.ID, "dev", def, cases)
		if err != nil {
			t.Fatal(err)
		}
		return risk.Acceptance.Cases
	}
	rel, err := rt.Store.GetActiveRelease(ctx, "commerce-orders", "dev")
	if err != nil {
		t.Fatal(err)
	}
	var def contract.APIDefinition
	if err := json.Unmarshal(rel.DefinitionJSON, &def); err != nil {
		t.Fatal(err)
	}
	checks := propose(def,
		governance.AcceptanceCase{Name: "wrong value", ExpectValues: map[string]any{"status": "unavailable"}},
		governance.AcceptanceCase{Name: "wrong type", ExpectTypes: map[string]string{"id": "string"}},
		governance.AcceptanceCase{Name: "wrong mask", ExpectMasked: map[string]string{"customer_email": "phone"}},
	)
	for _, c := range checks {
		want := c.Name == "list-paid-orders"
		if c.HTTPPassed == nil || c.MCPPassed == nil || *c.HTTPPassed != want || *c.MCPPassed != want {
			t.Fatalf("field assertions: %+v", c)
		}
	}
	def = contract.APIDefinition{API: contract.APIMeta{ID: "unavailable-source", Kind: contract.KindSQLRead,
		Method: "GET", Path: "/unavailable-source", DataSource: "unavailable-source"}, SQL: "SELECT 1 AS id"}
	no := false
	checks = propose(def, governance.AcceptanceCase{Name: "expected delegation failure", ExpectOK: &no, ExpectErrorCode: berr.CodeOBORequired})
	if len(checks) != 1 {
		t.Fatalf("expected one check: %+v", checks)
	}
	c := checks[0]
	if c.Passed || c.HTTPPassed == nil || *c.HTTPPassed || c.MCPPassed == nil || *c.MCPPassed ||
		strings.Count(c.Error, berr.CodeDatasourceUnavailable) != 2 {
		t.Fatalf("wrong business error must fail both channels: %+v", c)
	}

	// Verify inProcessAcceptanceRunner.buildReq preserves Query config on both HTTP and MCP.
	rel, err = rt.Store.GetActiveRelease(ctx, "commerce-orders", "dev")
	if err != nil {
		t.Fatal(err)
	}
	var qdef contract.APIDefinition
	if err := json.Unmarshal(rel.DefinitionJSON, &qdef); err != nil {
		t.Fatal(err)
	}
	qdef.API.Query = &contract.QueryConfig{
		Filters: []contract.FilterField{{Name: "order_status_filter", Column: "status", Type: "STRING", Operators: []string{"eq"}}},
	}
	checks = propose(qdef,
		governance.AcceptanceCase{
			Name:            "query-disallowed-operator",
			Params:          map[string]any{"order_status_filter": "like:p%"},
			ExpectOK:        &no,
			ExpectErrorCode: berr.CodeValidationFailed,
		},
	)
	var foundQueryCheck bool
	for _, qc := range checks {
		if qc.Name == "query-disallowed-operator" {
			foundQueryCheck = true
			if !qc.Passed || qc.HTTPPassed == nil || !*qc.HTTPPassed || qc.MCPPassed == nil || !*qc.MCPPassed {
				t.Fatalf("expected declared Query config to be enforced on both HTTP and MCP acceptance channels: %+v", qc)
			}
		}
	}
	if !foundQueryCheck {
		t.Fatalf("missing query-disallowed-operator check: %+v", checks)
	}
}
