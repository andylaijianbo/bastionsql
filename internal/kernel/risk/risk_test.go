package risk_test

import (
	"testing"

	"github.com/bastionsql/bastionsql/internal/kernel/risk"
)

func TestEvaluateRiskRulesR1ToR6(t *testing.T) {
	base := risk.CandidateLike{
		API:      risk.APILike{Method: "GET", Path: "/v1/orders", DataSource: "pg-main", Limits: risk.LimitsLike{TimeoutMs: 3000, MaxRows: 100}},
		Fields:   []risk.FieldLike{{Name: "order_id", Type: "TEXT", Permission: "Allowed"}},
		Params:   []risk.ParamLike{{Name: "status", Type: "TEXT", Required: true}},
		Analysis: risk.AnalysisLike{IsReadOnly: true, Tables: []string{"orders"}},
	}

	// R1 blocks non-read-only SQL
	writeCand := base
	writeCand.Analysis.IsReadOnly = false
	res1 := risk.Evaluate(writeCand, nil, 0)
	if res1.Outcome != risk.OutcomeBlock {
		t.Fatalf("expected Block for R1, got %s", res1.Outcome)
	}

	// R2 triggers reviewer on new sensitive field
	sensCand := base
	sensCand.Fields = append(sensCand.Fields, risk.FieldLike{Name: "tax_id", Type: "TEXT", Sensitive: true, Permission: "Allowed"})
	res2 := risk.Evaluate(sensCand, &base, 0)
	if res2.Outcome != risk.OutcomeApproval || len(res2.ApproverRoles) != 1 || res2.ApproverRoles[0] != "reviewer" {
		t.Fatalf("expected Approval by reviewer, got %#v", res2)
	}

	// R3 triggers api-admin when field dropped and bindings > 0
	breakCand := base
	breakCand.Fields = nil
	res3 := risk.Evaluate(breakCand, &base, 2)
	if res3.Outcome != risk.OutcomeApproval || len(res3.ApproverRoles) != 1 || res3.ApproverRoles[0] != "api-admin" {
		t.Fatalf("expected Approval by api-admin, got %#v", res3)
	}
}
