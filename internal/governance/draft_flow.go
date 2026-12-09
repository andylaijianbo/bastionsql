package governance

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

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
	existing, err := s.store.GetAPI(ctx, apiID)
	if err != nil {
		return nil, nil, err
	}
	if existing != nil {
		if err := s.checkEditLock(ctx, apiID, actor.ID); err != nil {
			return nil, nil, err
		}
	}
	casesStr, activeNo, ownerTeam, ownerID := "[]", 0, actor.Team, actor.ID
	if acceptanceCases != nil {
		b, _ := json.Marshal(acceptanceCases)
		casesStr = string(b)
	} else if existing != nil && existing.AcceptanceCases != "" {
		casesStr = existing.AcceptanceCases
	}
	if existing != nil {
		activeNo = existing.ActiveReleaseNo
		if existing.OwnerTeam != "" {
			ownerTeam = existing.OwnerTeam
		}
		if existing.OwnerID != "" {
			ownerID = existing.OwnerID
		}
	}
	name := strings.TrimSpace(def.API.Name)
	if name == "" {
		name = apiID
	}
	defBytes, err := json.Marshal(def)
	if err != nil {
		return nil, nil, err
	}
	now := time.Now().UTC()
	rec := store.APIRecord{
		ID: apiID, Name: name, OwnerTeam: ownerTeam, OwnerID: ownerID, ActiveReleaseNo: activeNo,
		AcceptanceCases: casesStr, DraftDefinitionJSON: defBytes, DraftUpdatedBy: actor.ID, DraftUpdatedAt: &now,
	}
	if err := s.store.UpsertAPI(ctx, rec); err != nil {
		return nil, nil, err
	}
	if err := s.store.SaveAPIDraft(ctx, apiID, defBytes, actor.ID); err != nil {
		return nil, nil, fmt.Errorf("persist API draft: %w", err)
	}
	s.appendAudit(ctx, actor.ID, "api.draft_saved", "api", apiID, "API draft saved", map[string]any{"via": via, "compiledKind": capIR.Kind})
	return &rec, capIR, nil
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
	cases = append(cases, extraCases...)
	rep := s.runAcceptance(ctx, env, capIR, cases)
	risk.Acceptance = &rep
	casesBytes, err := json.Marshal(cases)
	if err != nil {
		return nil, nil, err
	}
	riskBytes, _ := json.Marshal(risk)
	cand := store.CandidateRecord{
		ID: ids.New("cand_", 16), APIID: apiID, Environment: env, BaseReleaseNo: baseNo, State: "PROPOSED",
		ProposedBy: actor.ID, ProposedVia: via, DefinitionJSON: defBytes, DefinitionHash: defHash, PolicyHash: s.policyHash(),
		RiskJSON: riskBytes, AcceptanceCases: string(casesBytes),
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
	var def contract.APIDefinition
	if err := json.Unmarshal(cand.DefinitionJSON, &def); err != nil {
		return nil, nil, err
	}
	capIR, err := contract.CompileCapabilityIR(cand.APIID, def)
	if err != nil {
		return nil, nil, err
	}
	cases, err := parseAcceptanceCases(cand.AcceptanceCases)
	if err != nil {
		return nil, nil, berr.New(berr.CodeValidationFailed, err.Error())
	}
	rep := s.runAcceptance(ctx, cand.Environment, capIR, cases)
	var risk CandidateRiskBundle
	_ = json.Unmarshal(cand.RiskJSON, &risk)
	risk.Acceptance = &rep
	riskBytes, _ := json.Marshal(risk)
	if err := s.store.UpdateCandidateState(ctx, cand.ID, cand.State, riskBytes); err != nil {
		return nil, nil, err
	}
	cand.RiskJSON = riskBytes
	return cand, &rep, nil
}
