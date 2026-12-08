package governance

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/ids"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/bastionsql/bastionsql/internal/store"
)

func (s *Service) ApproveCandidate(ctx context.Context, actor *store.AccountRecord, via, candID, decision, comment string) (*store.CandidateRecord, error) {
	if err := requireHumanLifecycle(via, "approve or reject", true, ""); err != nil {
		return nil, err
	}
	cand, err := s.getCandidateOrErr(ctx, candID)
	if err != nil {
		return nil, err
	}
	var risk CandidateRiskBundle
	_ = json.Unmarshal(cand.RiskJSON, &risk)
	reqRole := strings.ToLower(strings.TrimSpace(risk.RequiredRole))
	allowedApprove := CanApprove(actor, risk.RequiredRole) || ((reqRole == "" || reqRole == rbac.RoleReviewer || reqRole == rbac.RoleDeveloper) && s.HasPermission(ctx, actor, rbac.PermAPIApprove))
	if !allowedApprove {
		return nil, berr.New(berr.CodeForbidden, fmt.Sprintf("Human reviewer with role >= %q is required to approve", risk.RequiredRole))
	}
	if !s.allowSelfApproval && actor.ID == cand.ProposedBy {
		return nil, berr.New(berr.CodeForbidden, "Separation of duties violation: proposer cannot self-approve this candidate")
	}
	if cand.State != "PROPOSED" {
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Candidate %q in state %q cannot be reviewed", candID, cand.State))
	}
	normDecision, nextState, err := normalizeReviewDecision(decision)
	if err != nil {
		return nil, err
	}
	polHash := s.policyHash()
	if cand.PolicyHash != "" && polHash != "" && cand.PolicyHash != polHash && normDecision == "Approved" {
		return nil, berr.New(berr.CodeApprovalStale, "Approval policy changed since candidate proposal; re-propose candidate against current policy")
	}
	approvals, err := s.store.ListApprovals(ctx, cand.ID)
	if err != nil {
		return nil, err
	}
	distinct := map[string]bool{actor.ID: true}
	for _, a := range approvals {
		if a.Decision == "Approved" && a.DefinitionHash == cand.DefinitionHash && (polHash == "" || a.PolicyHash == polHash) {
			if a.ReviewerID == actor.ID && normDecision == "Approved" {
				return nil, berr.New(berr.CodeValidationFailed, "Reviewer has already approved this candidate version")
			}
			distinct[a.ReviewerID] = true
		}
	}
	if normDecision == "Approved" && len(distinct) < max(risk.RequiredCount, 1) {
		nextState = "PROPOSED"
	}
	if err := s.store.CreateApproval(ctx, store.ApprovalRecord{
		ID: ids.New("appr_", 16), CandidateID: cand.ID, APIID: cand.APIID, Environment: cand.Environment,
		DefinitionHash: cand.DefinitionHash, PolicyHash: polHash, BaseReleaseNo: cand.BaseReleaseNo, ReviewerID: actor.ID, Decision: normDecision, Comment: comment,
	}); err != nil {
		return nil, err
	}
	if nextState != cand.State {
		if err := s.store.UpdateCandidateState(ctx, cand.ID, nextState, nil); err != nil {
			return nil, err
		}
		cand.State = nextState
	}
	evType := "candidate." + strings.ToLower(nextState)
	s.auditPublish(ctx, actor.ID, evType, "candidate", cand.ID, "Candidate review recorded",
		map[string]any{"decision": normDecision, "definitionHash": cand.DefinitionHash, "policyHash": polHash, "comment": comment},
		evType, cand.APIID, cand.Environment, map[string]any{"candidateId": cand.ID})
	return cand, nil
}

func normalizeReviewDecision(decision string) (string, string, error) {
	switch strings.ToLower(strings.TrimSpace(decision)) {
	case "", "approved", "approve":
		return "Approved", "APPROVED", nil
	case "changesrequested", "changes_requested", "rejected", "reject":
		return "ChangesRequested", "REJECTED", nil
	default:
		return "", "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported review decision %q", decision))
	}
}

func (s *Service) ActivateCandidate(ctx context.Context, actor *store.AccountRecord, via, candID string) (*store.ReleaseRecord, error) {
	if err := requireHumanLifecycle(via, "activate", s.HasPermission(ctx, actor, rbac.PermAPIActivate), "api:activate permission is required to activate a release"); err != nil {
		return nil, err
	}
	cand, err := s.getCandidateOrErr(ctx, candID)
	if err != nil {
		return nil, err
	}
	if cand.State != "APPROVED" {
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Candidate %q must be APPROVED before activation (current state: %s)", candID, cand.State))
	}
	var risk CandidateRiskBundle
	_ = json.Unmarshal(cand.RiskJSON, &risk)
	if risk.Acceptance != nil && !risk.Acceptance.Passed {
		return nil, berr.New(berr.CodeAcceptanceFailed, "Candidate cannot be activated while dual-channel acceptance checks are failing")
	}
	polHash := s.policyHash()
	activeRel, err := s.store.GetActiveRelease(ctx, cand.APIID, cand.Environment)
	if err != nil {
		return nil, err
	}
	curRelNo := 0
	if activeRel != nil {
		curRelNo = activeRel.ReleaseNo
	}
	if cand.BaseReleaseNo != curRelNo {
		return nil, berr.New(berr.CodeApprovalStale, fmt.Sprintf("Stale candidate: baseReleaseNo=%d no longer matches active release=%d", cand.BaseReleaseNo, curRelNo))
	}
	approvals, err := s.store.ListApprovals(ctx, cand.ID)
	if err != nil {
		return nil, err
	}
	validReviewers := map[string]bool{}
	for _, a := range approvals {
		if a.Decision == "ChangesRequested" && a.DefinitionHash == cand.DefinitionHash {
			return nil, berr.New(berr.CodeApprovalStale, "Candidate has a ChangesRequested review")
		}
		if a.Decision == "Approved" && a.DefinitionHash == cand.DefinitionHash && a.BaseReleaseNo == cand.BaseReleaseNo &&
			(polHash == "" || a.PolicyHash == polHash) && (s.allowSelfApproval || a.ReviewerID != cand.ProposedBy) {
			validReviewers[a.ReviewerID] = true
		}
	}
	if len(validReviewers) < max(risk.RequiredCount, 1) {
		return nil, berr.New(berr.CodeForbidden, fmt.Sprintf("Requires %d valid human approval(s) matching definitionHash and current policyHash", max(risk.RequiredCount, 1)))
	}
	rel := store.ReleaseRecord{APIID: cand.APIID, ReleaseNo: curRelNo + 1, Environment: cand.Environment, CandidateID: cand.ID, DefinitionJSON: cand.DefinitionJSON, DefinitionHash: cand.DefinitionHash, CreatedBy: actor.ID}
	if err := s.publishRelease(ctx, actor.ID, rel, "release.activated", "Release activated", map[string]any{"candidateId": cand.ID, "definitionHash": cand.DefinitionHash, "policyHash": polHash}); err != nil {
		return nil, err
	}
	if err := s.store.UpdateCandidateState(ctx, cand.ID, "ACTIVATED", nil); err != nil {
		return nil, err
	}
	_ = s.store.ReleaseEditLock(ctx, cand.APIID, actor.ID, true)
	return &rel, nil
}

func (s *Service) RollbackRelease(ctx context.Context, actor *store.AccountRecord, via, apiID, env string, targetVersion int) (*store.ReleaseRecord, error) {
	if err := requireHumanLifecycle(via, "rollback", s.HasPermission(ctx, actor, rbac.PermAPIActivate), "api:activate permission is required to rollback releases"); err != nil {
		return nil, err
	}
	env = environment.Normalize(text.FirstNonEmpty(env, environment.Dev))
	target, err := s.store.GetReleaseVersion(ctx, apiID, env, targetVersion)
	if err != nil {
		return nil, err
	}
	if target == nil {
		return nil, berr.New(berr.CodeNotFound, fmt.Sprintf("Release v%d for %s@%s not found", targetVersion, apiID, env))
	}
	curActive, err := s.store.GetActiveRelease(ctx, apiID, env)
	if err != nil {
		return nil, err
	}
	nextRelNo := targetVersion + 1
	if curActive != nil {
		nextRelNo = curActive.ReleaseNo + 1
	}
	rel := store.ReleaseRecord{APIID: apiID, ReleaseNo: nextRelNo, Environment: env, CandidateID: fmt.Sprintf("rollback-from-v%d", targetVersion), DefinitionJSON: target.DefinitionJSON, DefinitionHash: target.DefinitionHash, CreatedBy: actor.ID}
	return &rel, s.publishRelease(ctx, actor.ID, rel, "release.rolled_back", "Release rolled back", map[string]any{"targetVersion": targetVersion, "newReleaseNo": nextRelNo})
}
