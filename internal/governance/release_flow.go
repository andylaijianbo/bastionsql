package governance

import (
	"context"
	"fmt"
	"strings"

	"github.com/bastionsql/bastionsql/internal/contract"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/store"
)

func (s *Service) publishRelease(ctx context.Context, actorID string, rel store.ReleaseRecord, eventType, summary string, auditMeta map[string]any) error {
	if err := s.store.CreateRelease(ctx, rel); err != nil {
		return err
	}
	if apiRec, _ := s.store.GetAPI(ctx, rel.APIID); apiRec != nil {
		apiRec.ActiveReleaseNo = rel.ReleaseNo
		_ = s.store.UpsertAPI(ctx, *apiRec)
	}
	s.auditPublish(ctx, actorID, eventType, "release", fmt.Sprintf("%s@%s#v%d", rel.APIID, rel.Environment, rel.ReleaseNo), summary, auditMeta,
		eventType, rel.APIID, rel.Environment, map[string]any{"releaseNo": rel.ReleaseNo, "candidateId": rel.CandidateID})
	return nil
}

func (s *Service) evaluateImpact(env string, base, cand *contract.APIDefinition) (CandidateRiskBundle, error) {
	diff := ImpactDiff{HasBaseRelease: base != nil, IsWriteEndpoint: cand.API.Kind == contract.KindSQLWrite}
	var reasons []RiskReason
	var ruleHits []string
	requiredRole, riskLevel := rbac.RoleReviewer, "LOW"
	raiseRole := func(r string) {
		if roleRank(r) > roleRank(requiredRole) {
			requiredRole = r
		}
	}
	if base == nil {
		diff.SQLChanged = true
		reasons = append(reasons, riskReason("RISK_INITIAL_RELEASE", "Initial release candidate for environment "+env, "environment", env))
		ruleHits = append(ruleHits, "R2")
	} else {
		if strings.TrimSpace(base.SQL) != strings.TrimSpace(cand.SQL) {
			reasons = append(reasons, riskReason("RISK_SQL_TEMPLATE_MODIFIED", "SQL template modified"))
			diff.SQLChanged, ruleHits = true, append(ruleHits, "R2")
		}
		if base.API.DataSource != cand.API.DataSource {
			reasons = append(reasons, riskReason("RISK_DATASOURCE_CHANGED",
				fmt.Sprintf("Datasource changed %q -> %q", base.API.DataSource, cand.API.DataSource),
				"from", base.API.DataSource, "to", cand.API.DataSource))
			riskLevel, ruleHits = "HIGH", append(ruleHits, "R4")
			raiseRole(rbac.RolePlatformAdmin)
		}
		if base.API.Kind != cand.API.Kind {
			reasons = append(reasons, riskReason("RISK_KIND_CHANGED",
				fmt.Sprintf("Capability kind changed %s -> %s", base.API.Kind, cand.API.Kind),
				"from", string(base.API.Kind), "to", string(cand.API.Kind)))
			diff.KindChanged, riskLevel, ruleHits = true, "HIGH", append(ruleHits, "R3")
			raiseRole(rbac.RoleAPIAdmin)
		}
		baseF, candF := make(map[string]contract.FieldDef, len(base.Fields)), make(map[string]bool, len(cand.Fields))
		for _, f := range base.Fields {
			baseF[f.Name] = f
		}
		for _, f := range cand.Fields {
			candF[f.Name] = true
			if bf, ok := baseF[f.Name]; !ok {
				diff.AddedFields = append(diff.AddedFields, f.Name)
				if f.Permission != contract.FieldDenied {
					reasons = append(reasons, riskReason("RISK_FIELD_EXPOSED",
						fmt.Sprintf("Exposed field %q added (%s)", f.Name, f.Permission),
						"field", f.Name, "permission", string(f.Permission)))
					ruleHits = append(ruleHits, "R2")
					if f.Permission == contract.FieldAllowed && riskLevel == "LOW" {
						riskLevel = "MEDIUM"
					}
				}
			} else if permRank(f.Permission) > permRank(bf.Permission) || (bf.Mask != "" && f.Mask != bf.Mask) {
				reasons = append(reasons, riskReason("RISK_FIELD_WIDENED",
					fmt.Sprintf("Field %q visibility widened (%s -> %s)", f.Name, bf.Permission, f.Permission),
					"field", f.Name, "from", string(bf.Permission), "to", string(f.Permission)))
				diff.WidenedFields, riskLevel, ruleHits = append(diff.WidenedFields, f.Name), "HIGH", append(ruleHits, "R3")
				raiseRole(rbac.RoleAPIAdmin)
			}
		}
		for _, f := range base.Fields {
			if !candF[f.Name] {
				reasons = append(reasons, riskReason("RISK_FIELD_REMOVED",
					fmt.Sprintf("Field %q removed from contract", f.Name), "field", f.Name))
				diff.RemovedFields, ruleHits = append(diff.RemovedFields, f.Name), append(ruleHits, "R2")
				if riskLevel == "LOW" {
					riskLevel = "MEDIUM"
				}
			}
		}
		baseP, candP := make(map[string]bool, len(base.Params)), make(map[string]bool, len(cand.Params))
		for _, p := range base.Params {
			baseP[p.Name] = true
		}
		for _, p := range cand.Params {
			candP[p.Name] = true
			if !baseP[p.Name] {
				diff.AddedParams = append(diff.AddedParams, p.Name)
			}
		}
		for _, p := range base.Params {
			if !candP[p.Name] {
				diff.RemovedParams, ruleHits = append(diff.RemovedParams, p.Name), append(ruleHits, "R3")
			}
		}
		if base.API.Agentic != nil && base.API.Agentic.OBORequired && (cand.API.Agentic == nil || !cand.API.Agentic.OBORequired) {
			reasons = append(reasons, riskReason("RISK_OBO_WEAKENED", "OBO identity enforcement weakened"))
			diff.WeakenedOBO, riskLevel, ruleHits = true, "HIGH", append(ruleHits, "R4")
			raiseRole(rbac.RolePlatformAdmin)
		}
		if !equalRowScope(base.API.Agentic, cand.API.Agentic) {
			reasons = append(reasons, riskReason("RISK_ROW_SCOPE_MODIFIED", "OBO row-level tenant isolation modified"))
			riskLevel, ruleHits = "HIGH", append(ruleHits, "R4")
			raiseRole(rbac.RolePlatformAdmin)
		}
		if !equalUpstream(base.API.Upstream, cand.API.Upstream) {
			reasons = append(reasons, riskReason("RISK_UPSTREAM_MODIFIED", "HTTP upstream target or headers modified"))
			riskLevel, ruleHits = "HIGH", append(ruleHits, "R4")
			raiseRole(rbac.RolePlatformAdmin)
		}
		if cand.API.Limits.MaxRows > base.API.Limits.MaxRows ||
			cand.API.Limits.TimeoutMs > base.API.Limits.TimeoutMs ||
			(base.API.Limits.BatchThreshold > 0 && (cand.API.Limits.BatchThreshold == 0 || cand.API.Limits.BatchThreshold > base.API.Limits.BatchThreshold)) {
			reasons = append(reasons, riskReason("RISK_LIMITS_RELAXED", "Execution guardrail limits relaxed"))
			ruleHits = append(ruleHits, "R3")
			if riskLevel == "LOW" {
				riskLevel = "MEDIUM"
			}
			raiseRole(rbac.RoleAPIAdmin)
		}
	}
	if diff.IsWriteEndpoint {
		if riskLevel == "LOW" {
			riskLevel = "MEDIUM"
		}
		reasons = append(reasons, riskReason("RISK_WRITE_CAPABILITY", "Write capability modifies target data"))
		ruleHits = append(ruleHits, "R2")
	}
	requiredCount := 1
	if pol := s.Policy(); pol != nil {
		dec := pol.Evaluate(env, ruleHits)
		if dec.Blocked {
			return CandidateRiskBundle{}, berr.New(berr.CodeCompatibilityBlocked, dec.BlockReason)
		}
		if dec.RequiredRole != "" {
			raiseRole(dec.RequiredRole)
		}
		requiredCount = max(requiredCount, dec.RequiredCount)
		ruleHits = append(ruleHits, dec.MatchedRules...)
	}
	return CandidateRiskBundle{RiskLevel: riskLevel, RequiredRole: requiredRole, RequiredCount: requiredCount, RuleHits: dedupeStrings(ruleHits), Reasons: reasons, Diff: diff}, nil
}
