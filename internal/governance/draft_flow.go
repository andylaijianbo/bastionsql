package governance

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func (s *Service) SaveAPIDraft(ctx context.Context, actor *store.AccountRecord, via, apiID string, def contract.APIDefinition, acceptanceCases []AcceptanceCase) (*store.APIRecord, *contract.CapabilityIR, error) {
	return s.putDraft(ctx, actor, via, apiID, def, acceptanceCases, false)
}

func (s *Service) CreateAPIDraft(ctx context.Context, actor *store.AccountRecord, via, apiID string, def contract.APIDefinition, acceptanceCases []AcceptanceCase) (*store.APIRecord, *contract.CapabilityIR, error) {
	return s.putDraft(ctx, actor, via, apiID, def, acceptanceCases, true)
}

func (s *Service) putDraft(ctx context.Context, actor *store.AccountRecord, via, apiID string, def contract.APIDefinition, acceptanceCases []AcceptanceCase, createOnly bool) (*store.APIRecord, *contract.CapabilityIR, error) {
	if err := s.requireAny(ctx, actor, rbac.PermAPIEdit); err != nil {
		return nil, nil, err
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
	if err := s.validateCapabilitySQL(ctx, capIR, false); err != nil {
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
	if err := s.requireAny(ctx, actor, rbac.PermAPIEdit); err != nil {
		return nil, err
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

// ReleaseEditLock drops the caller's edit lock. A non-holder can only release
// a lock when it is stale, or when the caller administers the API: silently
// dropping someone else's live lock turns the lock into a no-op.
func (s *Service) ReleaseEditLock(ctx context.Context, actor *store.AccountRecord, apiID string) error {
	if err := s.requireAny(ctx, actor, rbac.PermAPIEdit); err != nil {
		return err
	}
	lock, err := s.store.GetEditLock(ctx, apiID)
	if err != nil {
		return err
	}
	if lock == nil {
		return berr.New(berr.CodeNotFound, fmt.Sprintf("API %q has no active edit lock", apiID))
	}
	force := lock.HolderID != actor.ID && HasAnyRole(actor, rbac.RoleAPIAdmin)
	if err := s.store.ReleaseEditLock(ctx, apiID, actor.ID, force); errors.Is(err, store.ErrEditLockHeld) {
		return berr.New(berr.CodeLockHeld, fmt.Sprintf("API %q is locked by %s; ask the holder to release it", apiID, lock.HolderName), map[string]any{
			"holderId": lock.HolderID, "holderName": lock.HolderName, "expiresAt": lock.ExpiresAt,
		})
	} else if err != nil {
		return err
	}
	details := map[string]any{"holderId": lock.HolderID, "holderName": lock.HolderName, "forced": force}
	s.appendAudit(ctx, actor.ID, "api.lock_released", "api", apiID, "Edit lock released", details)
	return nil
}

func (s *Service) ProposeCandidate(ctx context.Context, actor *store.AccountRecord, via, apiID, env string, def contract.APIDefinition, extraCases []AcceptanceCase) (*store.CandidateRecord, *CandidateRiskBundle, error) {
	if err := s.requireAny(ctx, actor, rbac.PermAPIPropose); err != nil {
		return nil, nil, err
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
	if err := s.validateCapabilitySQL(ctx, capIR, true); err != nil {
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
	auditDetails := map[string]any{"apiId": apiID, "environment": env, "via": via, "baseReleaseNo": baseNo, "definitionHash": defHash, "riskLevel": risk.RiskLevel}
	if err := s.store.CreateCandidate(ctx, cand, auditDetails); err != nil {
		return nil, nil, err
	}
	s.publish(ctx, "candidate.proposed", apiID, env, map[string]any{"candidateId": cand.ID, "riskLevel": risk.RiskLevel})
	return &cand, &risk, nil
}

func (s *Service) RunCandidateAcceptance(ctx context.Context, actor *store.AccountRecord, candID string) (*store.CandidateRecord, *AcceptanceReport, error) {
	// Acceptance is a review step, not an edit: approvers and activators must be
	// able to re-run the candidate's checks without holding api:edit. Proposers
	// keep access for their own self-check.
	if err := s.requireAny(ctx, actor, rbac.PermAPIEdit, rbac.PermAPIApprove, rbac.PermAPIActivate); err != nil {
		return nil, nil, err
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
		batch, err := s.releaseBatch(ctx, risk.BatchID)
		if err != nil {
			return nil, nil, err
		}
		items := make([]store.CandidateRecord, 0, len(batch.Items))
		for _, item := range batch.Items {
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
	_, capIR, err := contract.CompileStored(cand.APIID, cand.DefinitionJSON)
	if err != nil {
		return nil, err
	}
	// Candidates proposed before the authoring-time firewall existed (or
	// imported by another path) are re-checked before any acceptance run.
	if err := s.validateCapabilitySQL(ctx, capIR, true); err != nil {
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
