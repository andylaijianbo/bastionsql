package governance

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/kernel/ids"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/bastionsql/bastionsql/internal/store"
)

func (s *Service) SaveAPIDraft(ctx context.Context, actor *store.AccountRecord, via, apiID string, def contract.APIDefinition, acceptanceCases []AcceptanceCase) (*store.APIRecord, *contract.CapabilityIR, error) {
	return s.putDraft(ctx, actor, via, apiID, def, acceptanceCases, false)
}

func (s *Service) CreateAPIDraft(ctx context.Context, actor *store.AccountRecord, via, apiID string, def contract.APIDefinition, acceptanceCases []AcceptanceCase) (*store.APIRecord, *contract.CapabilityIR, error) {
	return s.putDraft(ctx, actor, via, apiID, def, acceptanceCases, true)
}

func (s *Service) putDraft(ctx context.Context, actor *store.AccountRecord, via, apiID string, def contract.APIDefinition, acceptanceCases []AcceptanceCase, createOnly bool) (*store.APIRecord, *contract.CapabilityIR, error) {
	if !s.HasPermission(ctx, actor, rbac.PermAPIEdit) {
		return nil, nil, berr.New(berr.CodeForbidden, "Account does not have api:edit permission")
	}
	if apiID = strings.TrimSpace(apiID); apiID == "" {
		apiID = strings.TrimSpace(def.API.ID)
	}
	if apiID == "" {
		return nil, nil, berr.New(berr.CodeValidationFailed, "apiId is required")
	}
	def.API.ID = apiID
	capIR, err := contract.CompileCapabilityIR(apiID, def)
	if err != nil {
		return nil, nil, err
	}
	if err := s.checkEditLock(ctx, apiID, actor.ID); err != nil {
		return nil, nil, err
	}
	var casesStr string
	if acceptanceCases != nil {
		b, err := json.Marshal(acceptanceCases)
		if err != nil {
			return nil, nil, err
		}
		casesStr = string(b)
	}
	name := strings.TrimSpace(def.API.Name)
	if name == "" {
		name = apiID
	}
	defBytes, err := json.Marshal(def)
	if err != nil {
		return nil, nil, err
	}
	rec, err := s.store.PutAPIDraft(ctx, store.APIRecord{
		ID: apiID, Name: name, OwnerTeam: actor.Team, OwnerID: actor.ID,
		AcceptanceCases: casesStr, DraftDefinitionJSON: defBytes, DraftUpdatedBy: actor.ID,
	}, createOnly)
	if err != nil {
		return nil, nil, err
	}
	if rec == nil {
		return nil, nil, berr.New(berr.CodeValidationFailed, "This API ID already exists. Choose a new ID.")
	}
	s.appendAudit(ctx, actor.ID, "api.draft_saved", "api", apiID, "API draft saved", map[string]any{"via": via, "compiledKind": capIR.Kind})
	return rec, capIR, nil
}

func (s *Service) AcquireEditLock(ctx context.Context, actor *store.AccountRecord, apiID string) (*store.EditLockRecord, error) {
	if !s.HasPermission(ctx, actor, rbac.PermAPIEdit) {
		return nil, berr.New(berr.CodeForbidden, "Account does not have api:edit permission")
	}
	lock, err := s.store.AcquireEditLock(ctx, apiID, actor.ID, actor.Name, s.editLockTTL)
	if errors.Is(err, store.ErrEditLockHeld) {
		holder, det := "another author", map[string]any(nil)
		if lock != nil {
			holder, det = lock.HolderName, map[string]any{"holderId": lock.HolderID, "holderName": lock.HolderName, "expiresAt": lock.ExpiresAt}
		}
		return lock, berr.New(berr.CodeLockHeld, fmt.Sprintf("API %q is currently locked by %s", apiID, holder), det)
	}
	if err != nil {
		return nil, err
	}
	s.appendAudit(ctx, actor.ID, "api.lock_acquired", "api", apiID, "Edit lock acquired", map[string]any{"expiresAt": lock.ExpiresAt})
	return lock, nil
}

func (s *Service) ReleaseEditLock(ctx context.Context, actor *store.AccountRecord, apiID string) error {
	if actor == nil || !strings.EqualFold(actor.Status, "active") {
		return berr.New(berr.CodeUnauthenticated, "Active authentication required")
	}
	if err := s.store.ReleaseEditLock(ctx, apiID, actor.ID, s.HasPermission(ctx, actor, rbac.PermAPIActivate)); errors.Is(err, store.ErrEditLockHeld) {
		return berr.New(berr.CodeLockHeld, "Cannot release an edit lock held by another author")
	} else if err != nil {
		return err
	}
	s.appendAudit(ctx, actor.ID, "api.lock_released", "api", apiID, "Edit lock released", nil)
	return nil
}

func (s *Service) ProposeCandidate(ctx context.Context, actor *store.AccountRecord, via, apiID, env string, def contract.APIDefinition, extraCases []AcceptanceCase) (*store.CandidateRecord, *CandidateRiskBundle, error) {
	if !s.HasPermission(ctx, actor, rbac.PermAPIPropose) {
		return nil, nil, berr.New(berr.CodeForbidden, "Account does not have api:propose permission")
	}
	return s.propose(ctx, actor, via, apiID, env, def, extraCases, nil, nil, "")
}

func (s *Service) propose(ctx context.Context, actor *store.AccountRecord, via, apiID, env string, def contract.APIDefinition, extraCases []AcceptanceCase, source *PromotionSource, expectedBase *int, batchID string) (*store.CandidateRecord, *CandidateRiskBundle, error) {
	env = environment.Normalize(text.FirstNonEmpty(env, environment.Dev))
	def.API.ID = apiID
	capIR, err := contract.CompileCapabilityIR(apiID, def)
	if err != nil {
		return nil, nil, err
	}
	defBytes, err := json.Marshal(def)
	if err != nil {
		return nil, nil, err
	}
	defHash, err := hash.DefinitionHash(def)
	if err != nil {
		return nil, nil, err
	}
	apiRec, err := s.store.GetAPI(ctx, apiID)
	if err != nil {
		return nil, nil, err
	}
	if apiRec == nil {
		if apiRec, _, err = s.SaveAPIDraft(ctx, actor, via, apiID, def, nil); err != nil {
			return nil, nil, err
		}
	}
	if err := s.checkEditLock(ctx, apiID, actor.ID); err != nil {
		return nil, nil, err
	}
	activeRel, err := s.store.GetActiveRelease(ctx, apiID, env)
	if err != nil {
		return nil, nil, err
	}
	baseNo := 0
	var baseDef *contract.APIDefinition
	if activeRel != nil {
		baseNo = activeRel.ReleaseNo
		var parsed contract.APIDefinition
		if json.Unmarshal(activeRel.DefinitionJSON, &parsed) == nil {
			baseDef = &parsed
		}
	}
	if expectedBase != nil && baseNo != *expectedBase {
		return nil, nil, berr.New(berr.CodeApprovalStale, "The production release changed. Review the updated comparison before submitting.")
	}
	risk, err := s.evaluateImpact(env, baseDef, &def)
	if err != nil {
		return nil, nil, err
	}
	var cases []AcceptanceCase
	if apiRec != nil && apiRec.AcceptanceCases != "" {
		if cases, err = parseAcceptanceCases(apiRec.AcceptanceCases); err != nil {
			return nil, nil, berr.New(berr.CodeValidationFailed, err.Error())
		}
	}
	// Keep the saved checks when a file also supplies candidate-specific checks.
	if len(extraCases) > 0 {
		seen := make(map[string]bool, len(cases))
		for _, c := range cases {
			raw, err := json.Marshal(c)
			if err != nil {
				return nil, nil, err
			}
			seen[string(raw)] = true
		}
		for _, c := range extraCases {
			raw, err := json.Marshal(c)
			if err != nil {
				return nil, nil, err
			}
			if !seen[string(raw)] {
				cases = append(cases, c)
				seen[string(raw)] = true
			}
		}
	}
	risk.Source = source
	risk.BatchID = batchID
	casesBytes, err := json.Marshal(cases)
	if err != nil {
		return nil, nil, err
	}
	cand := store.CandidateRecord{
		ID: ids.New("cand_", 16), APIID: apiID, Environment: env, BaseReleaseNo: baseNo, State: store.CandidateProposed,
		ProposedBy: actor.ID, ProposedVia: via, DefinitionJSON: defBytes, DefinitionHash: defHash, PolicyHash: s.policyHash(),
		AcceptanceCases: string(casesBytes),
	}
	if batchID != "" {
		return &cand, &risk, nil
	}
	if err := s.checkCandidateContracts(ctx, &cand, &risk, capIR, cases); err != nil {
		return nil, nil, err
	}
	if err := s.store.CreateCandidate(ctx, cand); err != nil {
		return nil, nil, err
	}
	s.auditPublish(ctx, actor.ID, "candidate.proposed", "candidate", cand.ID, "Release candidate proposed",
		map[string]any{"apiId": apiID, "environment": env, "via": via, "baseReleaseNo": baseNo, "definitionHash": defHash, "riskLevel": risk.RiskLevel},
		"candidate.proposed", apiID, env, map[string]any{"candidateId": cand.ID, "riskLevel": risk.RiskLevel})
	return &cand, &risk, nil
}

func (s *Service) RunCandidateAcceptance(ctx context.Context, actor *store.AccountRecord, candID string) (*store.CandidateRecord, *AcceptanceReport, error) {
	if !s.HasPermission(ctx, actor, rbac.PermAPIEdit) {
		return nil, nil, berr.New(berr.CodeForbidden, "Account does not have api:edit permission")
	}
	cand, err := s.getCandidateOrErr(ctx, candID)
	if err != nil {
		return nil, nil, err
	}
	if cand.State != store.CandidateProposed && cand.State != store.CandidateApproved {
		return nil, nil, berr.New(berr.CodeApprovalStale, "Acceptance is frozen for a closed candidate")
	}
	var risk CandidateRiskBundle
	if err := json.Unmarshal(cand.RiskJSON, &risk); err != nil {
		return nil, nil, err
	}
	if risk.BatchID != "" {
		batches, err := s.store.ReleaseBatches(ctx, risk.BatchID)
		if err != nil {
			return nil, nil, err
		}
		if len(batches) != 1 {
			return nil, nil, berr.New(berr.CodeNotFound, "Release batch not found")
		}
		items := make([]store.CandidateRecord, 0, len(batches[0].Items))
		for _, item := range batches[0].Items {
			sibling, err := s.getCandidateOrErr(ctx, item.CandidateID)
			if err != nil {
				return nil, nil, err
			}
			items = append(items, *sibling)
		}
		ctx = store.WithAcceptanceReleases(ctx, items)
	}
	rep, err := s.checkFrozenCandidate(ctx, cand, &risk)
	if err != nil {
		return nil, nil, err
	}
	if err := s.store.UpdateCandidateState(ctx, cand.ID, cand.State, cand.RiskJSON); err != nil {
		return nil, nil, err
	}
	cand, err = s.getCandidateOrErr(ctx, cand.ID)
	return cand, rep, err
}

func (s *Service) checkFrozenCandidate(ctx context.Context, cand *store.CandidateRecord, risk *CandidateRiskBundle) (*AcceptanceReport, error) {
	var def contract.APIDefinition
	if err := json.Unmarshal(cand.DefinitionJSON, &def); err != nil {
		return nil, err
	}
	capIR, err := contract.CompileCapabilityIR(cand.APIID, def)
	if err != nil {
		return nil, err
	}
	cases, err := parseAcceptanceCases(cand.AcceptanceCases)
	if err != nil {
		return nil, berr.New(berr.CodeValidationFailed, err.Error())
	}
	err = s.checkCandidateContracts(ctx, cand, risk, capIR, cases)
	return risk.Acceptance, err
}

func (s *Service) checkCandidateContracts(ctx context.Context, cand *store.CandidateRecord, risk *CandidateRiskBundle, ir *contract.CapabilityIR, cases []AcceptanceCase) error {
	rep := s.runAcceptance(ctx, cand.Environment, ir, cases)
	risk.Acceptance = &rep
	workflows, err := s.checkAffectedWorkflows(ctx, cand, ir)
	if err != nil {
		return err
	}
	risk.AffectedWorkflows = workflows
	cand.RiskJSON, err = json.Marshal(risk)
	return err
}
