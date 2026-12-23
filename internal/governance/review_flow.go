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
	if cand.State != store.CandidateProposed {
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Candidate %q in state %q cannot be reviewed", candID, cand.State))
	}
	normDecision, _, err := normalizeReviewDecision(decision)
	if err != nil {
		return nil, err
	}
	polHash := s.policyHash()
	if cand.PolicyHash != "" && polHash != "" && cand.PolicyHash != polHash && normDecision == store.DecisionApproved {
		return nil, berr.New(berr.CodeApprovalStale, "Approval policy changed since candidate proposal; re-propose candidate against current policy")
	}
	nextState, err := s.store.ReviewCandidate(ctx, store.ApprovalRecord{
		ID: ids.New("appr_", 16), CandidateID: cand.ID, APIID: cand.APIID, Environment: cand.Environment,
		DefinitionHash: cand.DefinitionHash, PolicyHash: polHash, BaseReleaseNo: cand.BaseReleaseNo, ReviewerID: actor.ID, Decision: normDecision, Comment: comment,
	}, risk.RequiredCount)
	if err != nil {
		return nil, err
	}
	cand.State = nextState
	switch nextState {
	case store.CandidateApproved:
		s.publish(ctx, "candidate.approved", cand.APIID, cand.Environment, map[string]any{"candidateId": cand.ID, "decision": normDecision, "comment": comment})
	case store.CandidateRejected:
		s.publish(ctx, "candidate.rejected", cand.APIID, cand.Environment, map[string]any{"candidateId": cand.ID, "decision": normDecision, "comment": comment})
	}
	return cand, nil
}

func normalizeReviewDecision(decision string) (string, string, error) {
	switch strings.ToLower(strings.TrimSpace(decision)) {
	case "", "approved", "approve":
		return store.DecisionApproved, store.CandidateApproved, nil
	case "changesrequested", "changes_requested", "rejected", "reject":
		return store.DecisionChangesRequested, store.CandidateRejected, nil
	default:
		return "", "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported review decision %q", decision))
	}
}

func (s *Service) validatedCandidate(ctx context.Context, actor *store.AccountRecord, via, candID, batchID string) (*store.CandidateRecord, error) {
	if err := requireHumanLifecycle(via, "activate", s.HasPermission(ctx, actor, rbac.PermAPIActivate), "api:activate permission is required to activate a release"); err != nil {
		return nil, err
	}
	cand, err := s.getCandidateOrErr(ctx, candID)
	if err != nil {
		return nil, err
	}
	var risk CandidateRiskBundle
	_ = json.Unmarshal(cand.RiskJSON, &risk)
	if risk.BatchID != batchID {
		return nil, berr.New(berr.CodeValidationFailed, "Activate this candidate through its release batch")
	}
	if cand.State == store.CandidateActivated {
		return cand, nil
	}
	if cand.State != store.CandidateApproved {
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Candidate %q must be APPROVED before activation (current state: %s)", candID, cand.State))
	}
	if risk.Acceptance == nil || !risk.Acceptance.Passed {
		return nil, berr.New(berr.CodeAcceptanceFailed, "Candidate cannot be activated until dual-channel acceptance checks pass")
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
	if cand.BaseReleaseNo != curRelNo && !(activeRel != nil && activeRel.CandidateID == cand.ID && activeRel.DefinitionHash == cand.DefinitionHash) {
		return nil, berr.New(berr.CodeApprovalStale, fmt.Sprintf("Stale candidate: baseReleaseNo=%d no longer matches active release=%d", cand.BaseReleaseNo, curRelNo))
	}
	approvals, err := s.store.ListApprovals(ctx, cand.ID)
	if err != nil {
		return nil, err
	}
	validReviewers := map[string]bool{}
	for _, a := range approvals {
		if a.Decision == store.DecisionChangesRequested && a.DefinitionHash == cand.DefinitionHash {
			return nil, berr.New(berr.CodeApprovalStale, "Candidate has a ChangesRequested review")
		}
		if a.Decision == store.DecisionApproved && a.DefinitionHash == cand.DefinitionHash && a.BaseReleaseNo == cand.BaseReleaseNo &&
			(polHash == "" || a.PolicyHash == polHash) && (s.allowSelfApproval || a.ReviewerID != cand.ProposedBy) {
			validReviewers[a.ReviewerID] = true
		}
	}
	if len(validReviewers) < max(risk.RequiredCount, 1) {
		return nil, berr.New(berr.CodeForbidden, fmt.Sprintf("Requires %d valid human approval(s) matching definitionHash and current policyHash", max(risk.RequiredCount, 1)))
	}
	return cand, nil
}

func (s *Service) ActivateCandidate(ctx context.Context, actor *store.AccountRecord, via, candID string) (*store.ReleaseRecord, error) {
	cand, err := s.validatedCandidate(ctx, actor, via, candID, "")
	if err != nil {
		return nil, err
	}
	if err := s.store.ActivateCandidates(ctx, []store.CandidateRecord{*cand}, actor.ID, ""); err != nil {
		return nil, err
	}
	s.publish(ctx, "candidate.activated", cand.APIID, cand.Environment, map[string]any{"candidateId": cand.ID, "releaseNo": cand.BaseReleaseNo + 1})
	return s.store.GetReleaseVersion(ctx, cand.APIID, cand.Environment, cand.BaseReleaseNo+1)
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
	rel := store.ReleaseRecord{APIID: apiID, ReleaseNo: nextRelNo, Environment: env, CandidateID: store.RollbackCandidateID(targetVersion), DefinitionJSON: target.DefinitionJSON, DefinitionHash: target.DefinitionHash, CreatedBy: actor.ID}
	return &rel, s.store.CommitRollback(ctx, rel, targetVersion)
}
