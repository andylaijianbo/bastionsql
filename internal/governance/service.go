package governance

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/governance/policy"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
)

const (
	ViaHTTP      = "http"
	ViaMCPAuthor = "mcp_author"
)

type Options struct {
	AllowSelfApproval bool
	EditLockTTL       time.Duration
}

type ImpactDiff struct {
	HasBaseRelease  bool     `json:"hasBaseRelease"`
	SQLChanged      bool     `json:"sqlChanged"`
	KindChanged     bool     `json:"kindChanged"`
	AddedFields     []string `json:"addedFields,omitempty"`
	RemovedFields   []string `json:"removedFields,omitempty"`
	WidenedFields   []string `json:"widenedFields,omitempty"`
	AddedParams     []string `json:"addedParams,omitempty"`
	RemovedParams   []string `json:"removedParams,omitempty"`
	WeakenedOBO     bool     `json:"weakenedObo,omitempty"`
	IsWriteEndpoint bool     `json:"isWriteEndpoint,omitempty"`
}

// RiskReason is a machine-readable impact reason. Code drives UI i18n; Text is
// the English fallback used by CLI output.
type RiskReason struct {
	Code   string            `json:"code"`
	Params map[string]string `json:"params,omitempty"`
	Text   string            `json:"text,omitempty"`
}

type CandidateRiskBundle struct {
	RiskLevel     string            `json:"riskLevel"`
	RequiredRole  string            `json:"requiredRole,omitempty"`
	RequiredCount int               `json:"requiredCount,omitempty"`
	RuleHits      []string          `json:"ruleHits,omitempty"`
	Reasons       []RiskReason      `json:"reasons,omitempty"`
	Diff          ImpactDiff        `json:"diff"`
	Acceptance    *AcceptanceReport `json:"acceptance,omitempty"`
}

func riskReason(code, text string, params ...string) RiskReason {
	r := RiskReason{Code: code, Text: text}
	if len(params) >= 2 {
		r.Params = make(map[string]string, len(params)/2)
		for i := 0; i+1 < len(params); i += 2 {
			r.Params[params[i]] = params[i+1]
		}
	}
	return r
}

type Service struct {
	store             store.Store
	policyMu          sync.RWMutex
	policy            *policy.Policy
	runner            AcceptanceChannelRunner
	allowSelfApproval bool
	editLockTTL       time.Duration
	roleMu            sync.RWMutex
	roleCache         map[string]map[string]bool
	roleSeq           uint64
	roleExpNano       int64
}

func NewService(st store.Store, pol *policy.Policy, opts Options) *Service {
	ttl := opts.EditLockTTL
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	return &Service{store: st, policy: pol, allowSelfApproval: opts.AllowSelfApproval, editLockTTL: ttl}
}

func (s *Service) SetAcceptanceRunner(r AcceptanceChannelRunner) {
	s.policyMu.Lock()
	s.runner = r
	s.policyMu.Unlock()
}
func (s *Service) Policy() *policy.Policy {
	s.policyMu.RLock()
	p := s.policy
	s.policyMu.RUnlock()
	return p
}
func (s *Service) ReloadPolicy(pol *policy.Policy) {
	s.policyMu.Lock()
	s.policy = pol
	s.policyMu.Unlock()
}

func (s *Service) rolePermissions(ctx context.Context) map[string]map[string]bool {
	var seq uint64
	if mp, ok := s.store.(interface{ MutationSeq() uint64 }); ok {
		seq = mp.MutationSeq()
	}
	now := time.Now().UnixNano()
	s.roleMu.RLock()
	if s.roleCache != nil && s.roleSeq == seq && now < s.roleExpNano {
		c := s.roleCache
		s.roleMu.RUnlock()
		return c
	}
	s.roleMu.RUnlock()

	built := make(map[string]map[string]bool)
	builtinIDs := make(map[string]bool)
	for _, r := range BuiltinRoles() {
		id := strings.ToLower(r.ID)
		builtinIDs[id] = true
		pm := make(map[string]bool, len(r.Permissions))
		for _, p := range r.Permissions {
			pm[p] = true
		}
		built[id] = pm
	}
	if s.store != nil {
		if custom, err := s.store.ListRoles(ctx); err == nil {
			for _, r := range custom {
				id := strings.ToLower(strings.TrimSpace(r.ID))
				if id == "" || builtinIDs[id] {
					continue
				}
				pm := make(map[string]bool, len(r.Permissions))
				for _, p := range r.Permissions {
					pm[p] = true
				}
				built[id] = pm
			}
		}
	}
	s.roleMu.Lock()
	s.roleCache, s.roleSeq, s.roleExpNano = built, seq, now+int64(5*time.Second)
	s.roleMu.Unlock()
	return built
}

func isHumanOnlyPerm(perm string) bool {
	switch perm {
	case "api:approve", "api:activate", "iam:manage", "datasource:manage", "consumer:manage", "component:manage", "access:request":
		return true
	default:
		return false
	}
}

func (s *Service) EffectivePermissions(ctx context.Context, acc *store.AccountRecord) []string {
	if acc == nil || !strings.EqualFold(acc.Status, "active") {
		return nil
	}
	rm := s.rolePermissions(ctx)
	isHuman := strings.EqualFold(acc.Kind, "human")
	set := make(map[string]bool)
	for _, roleName := range acc.Roles {
		for p := range rm[strings.ToLower(strings.TrimSpace(roleName))] {
			if isHumanOnlyPerm(p) && !isHuman {
				continue
			}
			set[p] = true
		}
	}
	out := make([]string, 0, len(set))
	for p := range set {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

func (s *Service) HasPermission(ctx context.Context, acc *store.AccountRecord, perm string) bool {
	if acc == nil || !strings.EqualFold(acc.Status, "active") {
		return false
	}
	if isHumanOnlyPerm(perm) && !strings.EqualFold(acc.Kind, "human") {
		return false
	}
	rm := s.rolePermissions(ctx)
	for _, roleName := range acc.Roles {
		if rm[strings.ToLower(strings.TrimSpace(roleName))][perm] {
			return true
		}
	}
	return false
}

func (s *Service) checkEditLock(ctx context.Context, apiID, actorID string) error {
	lock, err := s.store.GetEditLock(ctx, apiID)
	if err != nil {
		return err
	}
	if lock != nil && lock.HolderID != actorID {
		return berr.New(berr.CodeLockHeld, fmt.Sprintf("API %q is locked for editing by %s", apiID, lock.HolderName), map[string]any{
			"holderId": lock.HolderID, "holderName": lock.HolderName, "expiresAt": lock.ExpiresAt,
		})
	}
	return nil
}

func (s *Service) getCandidateOrErr(ctx context.Context, candID string) (*store.CandidateRecord, error) {
	cand, err := s.store.GetCandidate(ctx, candID)
	if err != nil {
		return nil, err
	}
	if cand == nil {
		return nil, berr.New(berr.CodeNotFound, fmt.Sprintf("Candidate %q not found", candID))
	}
	return cand, nil
}

func requireHumanLifecycle(via, action string, ok bool, roleErr string) error {
	if via == ViaMCPAuthor {
		return berr.New(berr.CodeForbidden, fmt.Sprintf("AI authoring tools (/mcp-author) cannot %s releases", action))
	}
	if !ok {
		return berr.New(berr.CodeForbidden, roleErr)
	}
	return nil
}

func (s *Service) SaveAPIDraft(ctx context.Context, actor *store.AccountRecord, via, apiID string, def contract.APIDefinition, acceptanceCases []AcceptanceCase) (*store.APIRecord, *contract.CapabilityIR, error) {
	if !s.HasPermission(ctx, actor, "api:edit") {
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
	rec := store.APIRecord{ID: apiID, Name: name, OwnerTeam: ownerTeam, OwnerID: ownerID, ActiveReleaseNo: activeNo, AcceptanceCases: casesStr}
	if err := s.store.UpsertAPI(ctx, rec); err != nil {
		return nil, nil, err
	}
	s.appendAudit(ctx, actor.ID, "api.draft_saved", "api", apiID, "API draft saved", map[string]any{"via": via, "compiledKind": capIR.Kind})
	return &rec, capIR, nil
}

func (s *Service) AcquireEditLock(ctx context.Context, actor *store.AccountRecord, apiID string) (*store.EditLockRecord, error) {
	if !s.HasPermission(ctx, actor, "api:edit") {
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
	if err := s.store.ReleaseEditLock(ctx, apiID, actor.ID, s.HasPermission(ctx, actor, "api:activate")); errors.Is(err, store.ErrEditLockHeld) {
		return berr.New(berr.CodeLockHeld, "Cannot release an edit lock held by another author")
	} else if err != nil {
		return err
	}
	s.appendAudit(ctx, actor.ID, "api.lock_released", "api", apiID, "Edit lock released", nil)
	return nil
}

func (s *Service) ProposeCandidate(ctx context.Context, actor *store.AccountRecord, via, apiID, env string, def contract.APIDefinition, extraCases []AcceptanceCase) (*store.CandidateRecord, *CandidateRiskBundle, error) {
	if !s.HasPermission(ctx, actor, "api:propose") {
		return nil, nil, berr.New(berr.CodeForbidden, "Account does not have api:propose permission")
	}
	if env == "" {
		env = "dev"
	}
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
	if cases = append(cases, extraCases...); len(cases) > 0 {
		rep := s.runAcceptance(ctx, env, capIR, cases)
		risk.Acceptance = &rep
	}
	riskBytes, _ := json.Marshal(risk)
	cand := store.CandidateRecord{
		ID: newRandomID("cand_"), APIID: apiID, Environment: env, BaseReleaseNo: baseNo, State: "PROPOSED",
		ProposedBy: actor.ID, ProposedVia: via, DefinitionJSON: defBytes, DefinitionHash: defHash, PolicyHash: s.policyHash(), RiskJSON: riskBytes,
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
	if !s.HasPermission(ctx, actor, "api:edit") {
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
	var cases []AcceptanceCase
	if apiRec, _ := s.store.GetAPI(ctx, cand.APIID); apiRec != nil && apiRec.AcceptanceCases != "" {
		if cases, err = parseAcceptanceCases(apiRec.AcceptanceCases); err != nil {
			return nil, nil, berr.New(berr.CodeValidationFailed, err.Error())
		}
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
	allowedApprove := CanApprove(actor, risk.RequiredRole) || ((reqRole == "" || reqRole == RoleReviewer || reqRole == RoleDeveloper) && s.HasPermission(ctx, actor, "api:approve"))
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
		ID: newRandomID("appr_"), CandidateID: cand.ID, APIID: cand.APIID, Environment: cand.Environment,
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
	if err := requireHumanLifecycle(via, "activate", s.HasPermission(ctx, actor, "api:activate"), "api:activate permission is required to activate a release"); err != nil {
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
	if err := requireHumanLifecycle(via, "rollback", s.HasPermission(ctx, actor, "api:activate"), "api:activate permission is required to rollback releases"); err != nil {
		return nil, err
	}
	if env == "" {
		env = "dev"
	}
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

func (s *Service) SubmitAccessRequest(ctx context.Context, actor *store.AccountRecord, consumerID, apiID, env string, requestedFields []string, rateLimitPerMin int, reason string) (*store.AccessRequestRecord, error) {
	if !s.HasPermission(ctx, actor, "access:request") {
		return nil, berr.New(berr.CodeForbidden, "access:request permission is required to submit access requests")
	}
	consumerID, apiID = strings.TrimSpace(consumerID), strings.TrimSpace(apiID)
	if consumerID == "" || apiID == "" {
		return nil, berr.New(berr.CodeValidationFailed, "consumerId and apiId are required")
	}
	if env = strings.TrimSpace(env); env == "" {
		env = "prod"
	}
	cons, err := s.store.GetConsumer(ctx, consumerID)
	if err != nil {
		return nil, err
	}
	if cons == nil {
		return nil, berr.New(berr.CodeNotFound, fmt.Sprintf("Consumer %q not found", consumerID))
	}
	rel, err := s.store.GetActiveRelease(ctx, apiID, env)
	if err != nil {
		return nil, err
	}
	if rel == nil {
		return nil, berr.New(berr.CodeNotFound, fmt.Sprintf("No active release for API %q in environment %q", apiID, env))
	}
	var def contract.APIDefinition
	if err := json.Unmarshal(rel.DefinitionJSON, &def); err != nil {
		return nil, err
	}
	fieldByLower := make(map[string]contract.FieldDef, len(def.Fields))
	for _, f := range def.Fields {
		fieldByLower[strings.ToLower(f.Name)] = f
	}
	var cleanFields []string
	seenFields := make(map[string]bool, len(requestedFields))
	for _, rf := range requestedFields {
		trimmed := strings.TrimSpace(rf)
		if trimmed == "" {
			continue
		}
		lower := strings.ToLower(trimmed)
		if len(fieldByLower) > 0 {
			f, ok := fieldByLower[lower]
			if !ok {
				return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Requested field %q is not defined on API %q", trimmed, apiID))
			}
			if f.Permission == contract.FieldDenied {
				return nil, berr.New(berr.CodeFieldDenied, fmt.Sprintf("Field %q is permanently Denied by API contract", f.Name))
			}
			trimmed = f.Name
		}
		if !seenFields[trimmed] {
			seenFields[trimmed] = true
			cleanFields = append(cleanFields, trimmed)
		}
	}
	if rateLimitPerMin <= 0 {
		rateLimitPerMin = 120
	} else if rateLimitPerMin > 10000 {
		rateLimitPerMin = 10000
	}
	req := store.AccessRequestRecord{
		ID: newRandomID("areq_"), ConsumerID: consumerID, APIID: apiID, Environment: env,
		RequestedFields: cleanFields, RateLimitPerMin: rateLimitPerMin, Reason: strings.TrimSpace(reason),
		State: "PENDING", RequestedBy: actor.ID,
	}
	if err := s.store.CreateAccessRequest(ctx, req); err != nil {
		return nil, err
	}
	s.auditPublish(ctx, actor.ID, "access_request.submitted", "access_request", req.ID, "Consumer access request submitted",
		map[string]any{"consumerId": consumerID, "apiId": apiID, "environment": env, "requestedFields": cleanFields, "rateLimitPerMin": rateLimitPerMin},
		"access_request.submitted", apiID, env, map[string]any{"requestId": req.ID, "consumerId": consumerID})
	return s.store.GetAccessRequest(ctx, req.ID)
}

func (s *Service) ReviewAccessRequest(ctx context.Context, actor *store.AccountRecord, via, reqID, decision, comment string) (*store.AccessRequestRecord, *store.AccessBindingRecord, error) {
	if err := requireHumanLifecycle(via, "review access requests", s.HasPermission(ctx, actor, "api:approve"), "api:approve permission is required to review access requests"); err != nil {
		return nil, nil, err
	}
	req, err := s.store.GetAccessRequest(ctx, reqID)
	if err != nil {
		return nil, nil, err
	}
	if req == nil {
		return nil, nil, berr.New(berr.CodeNotFound, fmt.Sprintf("Access request %q not found", reqID))
	}
	if req.State != "PENDING" {
		return nil, nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Access request %q in state %q has already been reviewed", reqID, req.State))
	}
	if !s.allowSelfApproval && actor.ID == req.RequestedBy {
		return nil, nil, berr.New(berr.CodeForbidden, "Separation of duties violation: requester cannot self-approve this access request")
	}
	norm := strings.ToLower(strings.TrimSpace(decision))
	var nextState, evType string
	switch norm {
	case "", "approve", "approved":
		nextState, evType = "APPROVED", "access_request.approved"
	case "reject", "rejected":
		nextState, evType = "REJECTED", "access_request.rejected"
	default:
		return nil, nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported access request decision %q", decision))
	}
	var binding *store.AccessBindingRecord
	var bindingID string
	if nextState == "APPROVED" {
		b := store.AccessBindingRecord{
			ID: newRandomID("bind_"), ConsumerID: req.ConsumerID, APIID: req.APIID, Environment: req.Environment,
			AllowedFields: req.RequestedFields, RateLimitPerMin: req.RateLimitPerMin, ApprovedBy: actor.ID,
		}
		if err := s.store.UpsertBinding(ctx, b); err != nil {
			return nil, nil, err
		}
		bindingID = b.ID
		binding, _ = s.store.GetBinding(ctx, req.ConsumerID, req.APIID, req.Environment)
	}
	if err := s.store.ReviewAccessRequest(ctx, req.ID, nextState, actor.ID, strings.TrimSpace(comment), bindingID); err != nil {
		return nil, nil, err
	}
	s.auditPublish(ctx, actor.ID, evType, "access_request", req.ID, "Consumer access request "+strings.ToLower(nextState),
		map[string]any{"consumerId": req.ConsumerID, "apiId": req.APIID, "environment": req.Environment, "bindingId": bindingID, "comment": comment},
		evType, req.APIID, req.Environment, map[string]any{"requestId": req.ID, "state": nextState, "bindingId": bindingID})
	updated, err := s.store.GetAccessRequest(ctx, req.ID)
	return updated, binding, err
}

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
	requiredRole, riskLevel := RoleReviewer, "LOW"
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
			raiseRole(RolePlatformAdmin)
		}
		if base.API.Kind != cand.API.Kind {
			reasons = append(reasons, riskReason("RISK_KIND_CHANGED",
				fmt.Sprintf("Capability kind changed %s -> %s", base.API.Kind, cand.API.Kind),
				"from", string(base.API.Kind), "to", string(cand.API.Kind)))
			diff.KindChanged, riskLevel, ruleHits = true, "HIGH", append(ruleHits, "R3")
			raiseRole(RoleAPIAdmin)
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
				raiseRole(RoleAPIAdmin)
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
			raiseRole(RolePlatformAdmin)
		}
		if !equalRowScope(base.API.Agentic, cand.API.Agentic) {
			reasons = append(reasons, riskReason("RISK_ROW_SCOPE_MODIFIED", "OBO row-level tenant isolation modified"))
			riskLevel, ruleHits = "HIGH", append(ruleHits, "R4")
			raiseRole(RolePlatformAdmin)
		}
		if !equalUpstream(base.API.Upstream, cand.API.Upstream) {
			reasons = append(reasons, riskReason("RISK_UPSTREAM_MODIFIED", "HTTP upstream target or headers modified"))
			riskLevel, ruleHits = "HIGH", append(ruleHits, "R4")
			raiseRole(RolePlatformAdmin)
		}
		if cand.API.Limits.MaxRows > base.API.Limits.MaxRows ||
			cand.API.Limits.TimeoutMs > base.API.Limits.TimeoutMs ||
			(base.API.Limits.BatchThreshold > 0 && (cand.API.Limits.BatchThreshold == 0 || cand.API.Limits.BatchThreshold > base.API.Limits.BatchThreshold)) {
			reasons = append(reasons, riskReason("RISK_LIMITS_RELAXED", "Execution guardrail limits relaxed"))
			ruleHits = append(ruleHits, "R3")
			if riskLevel == "LOW" {
				riskLevel = "MEDIUM"
			}
			raiseRole(RoleAPIAdmin)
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

func (s *Service) runAcceptance(ctx context.Context, env string, capIR *contract.CapabilityIR, cases []AcceptanceCase) AcceptanceReport {
	rep := AcceptanceReport{ExecutedAt: time.Now().UTC(), Passed: true, Cases: make([]AcceptanceCaseResult, 0, len(cases))}
	if len(cases) == 0 {
		return rep
	}
	s.policyMu.RLock()
	runner := s.runner
	s.policyMu.RUnlock()
	if runner == nil {
		rep.Passed = false
		for _, c := range cases {
			rep.Cases = append(rep.Cases, AcceptanceCaseResult{Name: c.Name, Error: "AcceptanceChannelRunner not configured"})
		}
		return rep
	}
	for _, c := range cases {
		var oboUser *store.AccountRecord
		if c.OBOUserID != "" {
			oboUser, _ = s.store.GetAccount(ctx, c.OBOUserID)
		}
		dryRun := c.DryRun || capIR.Kind == contract.KindSQLWrite
		httpStatus, httpPayload, httpErr := runner.InvokeHTTP(ctx, env, capIR, c.Params, c.Fields, oboUser, dryRun)
		httpOK := httpErr == nil && httpStatus >= 200 && httpStatus < 300
		if httpErr == nil && httpPayload != nil {
			if _, hasErr := httpPayload["error"]; hasErr {
				httpOK = false
			}
		}
		httpPass, httpMsg := evaluatePayloadAssertions(c, httpOK, httpPayload)
		if httpErr != nil {
			httpPass, httpMsg = false, httpErr.Error()
		}
		mcpIsErr, mcpPayload, mcpErr := runner.InvokeMCP(ctx, env, capIR, c.Params, c.Fields, oboUser, dryRun)
		mcpOK := mcpErr == nil && !mcpIsErr
		mcpPass, mcpMsg := evaluatePayloadAssertions(c, mcpOK, mcpPayload)
		if mcpErr != nil {
			mcpPass, mcpMsg = false, mcpErr.Error()
		}
		casePass := httpPass && mcpPass
		if !casePass {
			rep.Passed = false
		}
		var errs []string
		if !httpPass {
			errs = append(errs, "http: "+httpMsg)
		}
		if !mcpPass {
			errs = append(errs, "mcp: "+mcpMsg)
		}
		rep.Cases = append(rep.Cases, AcceptanceCaseResult{Name: c.Name, Passed: casePass, HTTPStatus: httpStatus, HTTPOK: httpOK, MCPOK: mcpOK, Error: strings.Join(errs, "; ")})
	}
	return rep
}

func (s *Service) policyHash() string {
	if p := s.Policy(); p != nil {
		return p.Hash
	}
	return ""
}
func permRank(p contract.FieldPermission) int {
	return map[contract.FieldPermission]int{contract.FieldDenied: 1, contract.FieldMasked: 2, contract.FieldAllowed: 3}[p]
}
func roleRank(role string) int {
	return map[string]int{RoleDeveloper: 1, RoleReviewer: 2, RoleAPIAdmin: 3, RolePlatformAdmin: 4, RoleAdmin: 4}[strings.ToLower(strings.TrimSpace(role))]
}
func dedupeStrings(in []string) []string {
	seen, out := make(map[string]bool, len(in)), make([]string, 0, len(in))
	for _, v := range in {
		if v != "" && !seen[v] {
			seen[v], out = true, append(out, v)
		}
	}
	return out
}
func (s *Service) appendAudit(ctx context.Context, actorID, action, resType, resID, summary string, meta map[string]any) {
	metaBytes, _ := json.Marshal(meta)
	_, _ = s.store.AppendAudit(ctx, audit.Event{EventID: newRandomID("evt_"), ActorID: actorID, Action: action, ResourceType: resType, ResourceID: resID, Summary: summary, MetadataJSON: string(metaBytes)})
}
func (s *Service) auditPublish(ctx context.Context, actorID, action, resType, resID, summary string, auditMeta map[string]any, evType, apiID, env string, evPayload map[string]any) {
	s.appendAudit(ctx, actorID, action, resType, resID, summary, auditMeta)
	_ = s.store.EventBus().Publish(ctx, store.DomainEvent{Type: evType, APIID: apiID, Environment: env, Payload: evPayload})
}
func newRandomID(prefix string) string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return prefix + hex.EncodeToString(b[:])
}

func equalRowScope(a, b *contract.AgenticConfig) bool {
	var ra, rb *contract.RowScopeSpec
	if a != nil {
		ra = a.RowScope
	}
	if b != nil {
		rb = b.RowScope
	}
	if ra == nil && rb == nil {
		return true
	}
	if ra == nil || rb == nil {
		return false
	}
	return ra.DepartmentColumn == rb.DepartmentColumn && ra.RegionColumn == rb.RegionColumn
}

func equalUpstream(a, b *contract.UpstreamConfig) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	if a.URL != b.URL || a.Method != b.Method || len(a.Headers) != len(b.Headers) {
		return false
	}
	for k, v := range a.Headers {
		if bv, ok := b.Headers[k]; !ok || bv != v {
			return false
		}
	}
	return true
}
