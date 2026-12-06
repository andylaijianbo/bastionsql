package governance

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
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

// Governance actor origin values.
const (
	ViaHTTP      = "http"
	ViaMCPAuthor = "mcp_author"
)

// Options configures GovernanceService behavior.
type Options struct {
	AllowSelfApproval bool
	EditLockTTL       time.Duration
}

// ImpactDiff summarizes schema/capability changes relative to the current active release.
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

// CandidateRiskBundle is stored inside CandidateRecord.RiskJSON.
type CandidateRiskBundle struct {
	RiskLevel    string            `json:"riskLevel"`
	RequiredRole string            `json:"requiredRole,omitempty"`
	RuleHits     []string          `json:"ruleHits,omitempty"`
	Reasons      []string          `json:"reasons,omitempty"`
	Diff         ImpactDiff        `json:"diff"`
	Acceptance   *AcceptanceReport `json:"acceptance,omitempty"`
}

// Service implements API drafting, edit locks, impact analysis, acceptance execution,
// ADR-0031 approval gating, release activation, and immutable rollback.
type Service struct {
	store             store.Store
	policyMu          sync.RWMutex
	policy            *policy.Policy
	runner            AcceptanceChannelRunner
	allowSelfApproval bool
	editLockTTL       time.Duration
}

func NewService(st store.Store, pol *policy.Policy, opts Options) *Service {
	ttl := opts.EditLockTTL
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	return &Service{
		store:             st,
		policy:            pol,
		allowSelfApproval: opts.AllowSelfApproval,
		editLockTTL:       ttl,
	}
}

// SetAcceptanceRunner wires the dual-plane HTTP+MCP acceptance runner during composition.
func (s *Service) SetAcceptanceRunner(r AcceptanceChannelRunner) {
	s.policyMu.Lock()
	defer s.policyMu.Unlock()
	s.runner = r
}

func (s *Service) Policy() *policy.Policy {
	s.policyMu.RLock()
	defer s.policyMu.RUnlock()
	return s.policy
}

func (s *Service) ReloadPolicy(pol *policy.Policy) {
	s.policyMu.Lock()
	defer s.policyMu.Unlock()
	s.policy = pol
}

// SaveAPIDraft validates and compiles an API definition (never mutating active releases directly),
// enforcing exclusive edit locks when the API already has an active release or an existing lock.
func (s *Service) SaveAPIDraft(
	ctx context.Context,
	actor *store.AccountRecord,
	via string,
	apiID string,
	def contract.APIDefinition,
	acceptanceCases []AcceptanceCase,
) (*store.APIRecord, *contract.CapabilityIR, error) {
	if !CanEditDraft(actor) {
		return nil, nil, berr.New(berr.CodeForbidden, "Account does not have authoring permissions")
	}
	if apiID == "" {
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
		lock, lErr := s.store.GetEditLock(ctx, apiID)
		if lErr != nil {
			return nil, nil, lErr
		}
		if lock != nil && lock.HolderID != actor.ID {
			return nil, nil, berr.New(berr.CodeLockHeld, fmt.Sprintf("API %q is locked for editing by %s", apiID, lock.HolderName), map[string]any{
				"holderId":   lock.HolderID,
				"holderName": lock.HolderName,
				"expiresAt":  lock.ExpiresAt,
			})
		}
	}

	casesStr := "[]"
	if acceptanceCases != nil {
		b, _ := json.Marshal(acceptanceCases)
		casesStr = string(b)
	} else if existing != nil && existing.AcceptanceCases != "" {
		casesStr = existing.AcceptanceCases
	}

	activeNo := 0
	ownerTeam := actor.Team
	ownerID := actor.ID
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

	rec := store.APIRecord{
		ID:              apiID,
		Name:            name,
		OwnerTeam:       ownerTeam,
		OwnerID:         ownerID,
		ActiveReleaseNo: activeNo,
		AcceptanceCases: casesStr,
	}
	if err := s.store.UpsertAPI(ctx, rec); err != nil {
		return nil, nil, err
	}

	s.appendAudit(ctx, actor.ID, "api.draft_saved", "api", apiID, "API draft saved", map[string]any{
		"via":          via,
		"compiledKind": capIR.Kind,
	})

	saved, err := s.store.GetAPI(ctx, apiID)
	return saved, capIR, err
}

func (s *Service) AcquireEditLock(ctx context.Context, actor *store.AccountRecord, apiID string) (*store.EditLockRecord, error) {
	if !CanEditDraft(actor) {
		return nil, berr.New(berr.CodeForbidden, "Account does not have authoring permissions")
	}
	lock, err := s.store.AcquireEditLock(ctx, apiID, actor.ID, actor.Name, s.editLockTTL)
	if errors.Is(err, store.ErrEditLockHeld) {
		return lock, berr.New(berr.CodeLockHeld, fmt.Sprintf("API %q is currently locked by %s", apiID, lock.HolderName), map[string]any{
			"holderId":   lock.HolderID,
			"holderName": lock.HolderName,
			"expiresAt":  lock.ExpiresAt,
		})
	}
	if err != nil {
		return nil, err
	}
	s.appendAudit(ctx, actor.ID, "api.lock_acquired", "api", apiID, "Edit lock acquired", map[string]any{"expiresAt": lock.ExpiresAt})
	return lock, nil
}

func (s *Service) ReleaseEditLock(ctx context.Context, actor *store.AccountRecord, apiID string) error {
	if actor == nil {
		return berr.New(berr.CodeUnauthenticated, "Authentication required")
	}
	force := CanActivateOrRollback(actor)
	err := s.store.ReleaseEditLock(ctx, apiID, actor.ID, force)
	if errors.Is(err, store.ErrEditLockHeld) {
		return berr.New(berr.CodeLockHeld, "Cannot release an edit lock held by another author")
	}
	if err != nil {
		return err
	}
	s.appendAudit(ctx, actor.ID, "api.lock_released", "api", apiID, "Edit lock released", nil)
	return nil
}

// ProposeCandidate compiles the draft definition, runs ADR-0031 impact analysis + policy evaluation,
// and runs HTTP+MCP acceptance checks before saving a PROPOSED CandidateRecord.
func (s *Service) ProposeCandidate(
	ctx context.Context,
	actor *store.AccountRecord,
	via string,
	apiID string,
	env string,
	def contract.APIDefinition,
	extraCases []AcceptanceCase,
) (*store.CandidateRecord, *CandidateRiskBundle, error) {
	if !CanPropose(actor) {
		return nil, nil, berr.New(berr.CodeForbidden, "Account cannot propose release candidates")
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
		// Ensure API record exists for this candidate
		if _, _, err := s.SaveAPIDraft(ctx, actor, via, apiID, def, extraCases); err != nil {
			return nil, nil, err
		}
		apiRec, _ = s.store.GetAPI(ctx, apiID)
	}

	lock, err := s.store.GetEditLock(ctx, apiID)
	if err != nil {
		return nil, nil, err
	}
	if lock != nil && lock.HolderID != actor.ID {
		return nil, nil, berr.New(berr.CodeLockHeld, fmt.Sprintf("API %q edit lock is held by %s", apiID, lock.HolderName))
	}

	activeRel, err := s.store.GetActiveRelease(ctx, apiID, env)
	if err != nil {
		return nil, nil, err
	}
	baseReleaseNo := 0
	var baseDef *contract.APIDefinition
	if activeRel != nil {
		baseReleaseNo = activeRel.ReleaseNo
		var parsed contract.APIDefinition
		if uErr := json.Unmarshal(activeRel.DefinitionJSON, &parsed); uErr == nil {
			baseDef = &parsed
		}
	}

	risk := s.evaluateImpact(env, baseDef, &def)

	// Run acceptance cases across HTTP and MCP if runner is available.
	cases := append([]AcceptanceCase{}, parseAcceptanceCases("")...)
	if apiRec != nil {
		cases = append(cases, parseAcceptanceCases(apiRec.AcceptanceCases)...)
	}
	if len(extraCases) > 0 {
		cases = append(cases, extraCases...)
	}
	if len(cases) > 0 {
		rep := s.runAcceptance(ctx, env, capIR, cases)
		risk.Acceptance = &rep
	}

	riskBytes, _ := json.Marshal(risk)
	polHash := ""
	if pol := s.Policy(); pol != nil {
		polHash = pol.Hash
	}

	cand := store.CandidateRecord{
		ID:             newRandomID("cand_"),
		APIID:          apiID,
		Environment:    env,
		BaseReleaseNo:  baseReleaseNo,
		State:          "PROPOSED",
		ProposedBy:     actor.ID,
		ProposedVia:    via,
		DefinitionJSON: defBytes,
		DefinitionHash: defHash,
		PolicyHash:     polHash,
		RiskJSON:       riskBytes,
	}
	if err := s.store.CreateCandidate(ctx, cand); err != nil {
		return nil, nil, err
	}

	s.appendAudit(ctx, actor.ID, "candidate.proposed", "candidate", cand.ID, "Release candidate proposed", map[string]any{
		"apiId":          apiID,
		"environment":    env,
		"via":            via,
		"baseReleaseNo":  baseReleaseNo,
		"definitionHash": defHash,
		"riskLevel":      risk.RiskLevel,
	})
	_ = s.store.EventBus().Publish(ctx, store.DomainEvent{
		Type:        "candidate.proposed",
		APIID:       apiID,
		Environment: env,
		Payload:     map[string]any{"candidateId": cand.ID, "riskLevel": risk.RiskLevel},
	})

	created, err := s.store.GetCandidate(ctx, cand.ID)
	return created, &risk, err
}

// RunCandidateAcceptance executes or re-runs HTTP and MCP acceptance checks on an existing candidate.
func (s *Service) RunCandidateAcceptance(ctx context.Context, actor *store.AccountRecord, candID string) (*store.CandidateRecord, *AcceptanceReport, error) {
	if actor == nil {
		return nil, nil, berr.New(berr.CodeUnauthenticated, "Authentication required")
	}
	cand, err := s.store.GetCandidate(ctx, candID)
	if err != nil {
		return nil, nil, err
	}
	if cand == nil {
		return nil, nil, berr.New(berr.CodeNotFound, fmt.Sprintf("Candidate %q not found", candID))
	}

	var def contract.APIDefinition
	if err := json.Unmarshal(cand.DefinitionJSON, &def); err != nil {
		return nil, nil, err
	}
	capIR, err := contract.CompileCapabilityIR(cand.APIID, def)
	if err != nil {
		return nil, nil, err
	}

	apiRec, _ := s.store.GetAPI(ctx, cand.APIID)
	var cases []AcceptanceCase
	if apiRec != nil {
		cases = parseAcceptanceCases(apiRec.AcceptanceCases)
	}
	if len(cases) == 0 {
		// Default smoke case if API has no custom acceptance cases configured.
		cases = []AcceptanceCase{{Name: "default-smoke", DryRun: capIR.Kind == contract.KindSQLWrite}}
	}

	rep := s.runAcceptance(ctx, cand.Environment, capIR, cases)

	var risk CandidateRiskBundle
	_ = json.Unmarshal(cand.RiskJSON, &risk)
	risk.Acceptance = &rep
	riskBytes, _ := json.Marshal(risk)

	if err := s.store.UpdateCandidateState(ctx, cand.ID, cand.State, riskBytes); err != nil {
		return nil, nil, err
	}
	updated, err := s.store.GetCandidate(ctx, cand.ID)
	return updated, &rep, err
}

// ApproveCandidate records a human reviewer's Approved or ChangesRequested decision.
// Explicitly refuses non-human / mcp_author invocations and checks Separation of Duties.
func (s *Service) ApproveCandidate(
	ctx context.Context,
	actor *store.AccountRecord,
	via string,
	candID string,
	decision string,
	comment string,
) (*store.CandidateRecord, error) {
	if via == ViaMCPAuthor {
		return nil, berr.New(berr.CodeForbidden, "AI authoring tools (/mcp-author) cannot approve or reject release candidates")
	}
	cand, err := s.store.GetCandidate(ctx, candID)
	if err != nil {
		return nil, err
	}
	if cand == nil {
		return nil, berr.New(berr.CodeNotFound, fmt.Sprintf("Candidate %q not found", candID))
	}

	var risk CandidateRiskBundle
	_ = json.Unmarshal(cand.RiskJSON, &risk)

	if !CanApprove(actor, risk.RequiredRole) {
		return nil, berr.New(berr.CodeForbidden, fmt.Sprintf("Human reviewer with role >= %q is required to approve", risk.RequiredRole))
	}
	if !s.allowSelfApproval && actor.ID == cand.ProposedBy {
		return nil, berr.New(berr.CodeForbidden, "Separation of duties violation: proposer cannot self-approve this candidate")
	}
	if cand.State != "PROPOSED" {
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Candidate %q in state %q cannot be reviewed", candID, cand.State))
	}

	normDecision := "Approved"
	nextState := "APPROVED"
	if strings.EqualFold(decision, "ChangesRequested") || strings.EqualFold(decision, "REJECTED") || strings.EqualFold(decision, "Reject") {
		normDecision = "ChangesRequested"
		nextState = "REJECTED"
	}

	polHash := ""
	if pol := s.Policy(); pol != nil {
		polHash = pol.Hash
	}
	if cand.PolicyHash != "" && polHash != "" && cand.PolicyHash != polHash && normDecision == "Approved" {
		return nil, berr.New(berr.CodeApprovalStale, "Approval policy changed since candidate proposal; re-propose candidate against current policy")
	}

	app := store.ApprovalRecord{
		ID:             newRandomID("appr_"),
		CandidateID:    cand.ID,
		APIID:          cand.APIID,
		Environment:    cand.Environment,
		DefinitionHash: cand.DefinitionHash,
		PolicyHash:     polHash,
		BaseReleaseNo:  cand.BaseReleaseNo,
		ReviewerID:     actor.ID,
		Decision:       normDecision,
		Comment:        comment,
	}
	if err := s.store.CreateApproval(ctx, app); err != nil {
		return nil, err
	}
	if err := s.store.UpdateCandidateState(ctx, cand.ID, nextState, nil); err != nil {
		return nil, err
	}

	s.appendAudit(ctx, actor.ID, "candidate."+strings.ToLower(nextState), "candidate", cand.ID, "Candidate review recorded", map[string]any{
		"decision":       normDecision,
		"definitionHash": cand.DefinitionHash,
		"policyHash":     polHash,
		"comment":        comment,
	})
	_ = s.store.EventBus().Publish(ctx, store.DomainEvent{
		Type:        "candidate." + strings.ToLower(nextState),
		APIID:       cand.APIID,
		Environment: cand.Environment,
		Payload:     map[string]any{"candidateId": cand.ID},
	})

	return s.store.GetCandidate(ctx, cand.ID)
}

// ActivateCandidate promotes an APPROVED candidate into an immutable ReleaseRecord and publishes EventBus invalidation.
func (s *Service) ActivateCandidate(ctx context.Context, actor *store.AccountRecord, via string, candID string) (*store.ReleaseRecord, error) {
	if via == ViaMCPAuthor {
		return nil, berr.New(berr.CodeForbidden, "AI authoring tools (/mcp-author) cannot activate releases")
	}
	if !CanActivateOrRollback(actor) {
		return nil, berr.New(berr.CodeForbidden, "Reviewer or admin role is required to activate a release")
	}

	cand, err := s.store.GetCandidate(ctx, candID)
	if err != nil {
		return nil, err
	}
	if cand == nil {
		return nil, berr.New(berr.CodeNotFound, fmt.Sprintf("Candidate %q not found", candID))
	}
	if cand.State != "APPROVED" {
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Candidate %q must be APPROVED before activation (current state: %s)", candID, cand.State))
	}

	// Verify matching approval still matches current policy hash and current active release base.
	polHash := ""
	if pol := s.Policy(); pol != nil {
		polHash = pol.Hash
	}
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
	validApproval := false
	for _, a := range approvals {
		if a.Decision == "Approved" && a.DefinitionHash == cand.DefinitionHash && (polHash == "" || a.PolicyHash == polHash) {
			validApproval = true
			break
		}
	}
	if !validApproval {
		return nil, berr.New(berr.CodeForbidden, "No valid human approval matches candidate definitionHash and current policyHash")
	}

	nextRelNo := curRelNo + 1
	rel := store.ReleaseRecord{
		APIID:          cand.APIID,
		ReleaseNo:      nextRelNo,
		Environment:    cand.Environment,
		CandidateID:    cand.ID,
		DefinitionJSON: cand.DefinitionJSON,
		DefinitionHash: cand.DefinitionHash,
		CreatedBy:      actor.ID,
	}
	if err := s.store.CreateRelease(ctx, rel); err != nil {
		return nil, err
	}
	if err := s.store.UpdateCandidateState(ctx, cand.ID, "ACTIVATED", nil); err != nil {
		return nil, err
	}
	if apiRec, _ := s.store.GetAPI(ctx, cand.APIID); apiRec != nil {
		apiRec.ActiveReleaseNo = nextRelNo
		_ = s.store.UpsertAPI(ctx, *apiRec)
	}
	_ = s.store.ReleaseEditLock(ctx, cand.APIID, actor.ID, true)

	s.appendAudit(ctx, actor.ID, "release.activated", "release", fmt.Sprintf("%s@%s#v%d", cand.APIID, cand.Environment, nextRelNo), "Release activated", map[string]any{
		"candidateId":    cand.ID,
		"definitionHash": cand.DefinitionHash,
		"policyHash":     polHash,
	})
	_ = s.store.EventBus().Publish(ctx, store.DomainEvent{
		Type:        "release.activated",
		APIID:       cand.APIID,
		Environment: cand.Environment,
		Payload:     map[string]any{"releaseNo": nextRelNo, "candidateId": cand.ID},
	})

	return s.store.GetActiveRelease(ctx, cand.APIID, cand.Environment)
}

// RollbackRelease appends a new immutable release copying targetVersion's exact definition and invalidates Data Plane caches.
func (s *Service) RollbackRelease(ctx context.Context, actor *store.AccountRecord, via string, apiID, env string, targetVersion int) (*store.ReleaseRecord, error) {
	if via == ViaMCPAuthor {
		return nil, berr.New(berr.CodeForbidden, "AI authoring tools (/mcp-author) cannot rollback active releases")
	}
	if !CanActivateOrRollback(actor) {
		return nil, berr.New(berr.CodeForbidden, "Reviewer or admin role is required to rollback releases")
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

	rel := store.ReleaseRecord{
		APIID:          apiID,
		ReleaseNo:      nextRelNo,
		Environment:    env,
		CandidateID:    fmt.Sprintf("rollback-from-v%d", targetVersion),
		DefinitionJSON: target.DefinitionJSON,
		DefinitionHash: target.DefinitionHash,
		CreatedBy:      actor.ID,
	}
	if err := s.store.CreateRelease(ctx, rel); err != nil {
		return nil, err
	}
	if apiRec, _ := s.store.GetAPI(ctx, apiID); apiRec != nil {
		apiRec.ActiveReleaseNo = nextRelNo
		_ = s.store.UpsertAPI(ctx, *apiRec)
	}

	s.appendAudit(ctx, actor.ID, "release.rolled_back", "release", fmt.Sprintf("%s@%s#v%d", apiID, env, nextRelNo), "Release rolled back", map[string]any{
		"targetVersion": targetVersion,
		"newReleaseNo":  nextRelNo,
	})
	_ = s.store.EventBus().Publish(ctx, store.DomainEvent{
		Type:        "release.rolled_back",
		APIID:       apiID,
		Environment: env,
		Payload:     map[string]any{"releaseNo": nextRelNo, "targetVersion": targetVersion},
	})

	return s.store.GetActiveRelease(ctx, apiID, env)
}

func (s *Service) evaluateImpact(env string, base *contract.APIDefinition, cand *contract.APIDefinition) CandidateRiskBundle {
	diff := ImpactDiff{
		HasBaseRelease:  base != nil,
		IsWriteEndpoint: cand.API.Kind == contract.KindSQLWrite,
	}
	var reasons []string
	var ruleHits []string
	requiredRole := RoleReviewer
	riskLevel := "LOW"

	if base == nil {
		diff.SQLChanged = true
		reasons = append(reasons, "Initial release candidate for environment "+env)
	} else {
		if strings.TrimSpace(base.SQL) != strings.TrimSpace(cand.SQL) {
			diff.SQLChanged = true
			reasons = append(reasons, "SQL template modified")
		}
		if base.API.Kind != cand.API.Kind {
			diff.KindChanged = true
			reasons = append(reasons, fmt.Sprintf("Capability kind changed %s -> %s", base.API.Kind, cand.API.Kind))
			riskLevel = "HIGH"
			requiredRole = RoleAPIAdmin
		}

		baseFields := map[string]contract.FieldDef{}
		for _, f := range base.Fields {
			baseFields[f.Name] = f
		}
		candFields := map[string]contract.FieldDef{}
		for _, f := range cand.Fields {
			candFields[f.Name] = f
			bf, ok := baseFields[f.Name]
			if !ok {
				diff.AddedFields = append(diff.AddedFields, f.Name)
			} else if permRank(f.Permission) > permRank(bf.Permission) || (bf.Mask != "" && f.Mask == "") {
				diff.WidenedFields = append(diff.WidenedFields, f.Name)
				reasons = append(reasons, fmt.Sprintf("Field %q visibility widened (%s -> %s)", f.Name, bf.Permission, f.Permission))
				riskLevel = "HIGH"
				ruleHits = append(ruleHits, "R3")
				requiredRole = RoleAPIAdmin
			}
		}
		for _, f := range base.Fields {
			if _, ok := candFields[f.Name]; !ok {
				diff.RemovedFields = append(diff.RemovedFields, f.Name)
				reasons = append(reasons, fmt.Sprintf("Field %q removed from contract", f.Name))
				if riskLevel == "LOW" {
					riskLevel = "MEDIUM"
				}
			}
		}

		baseParams := map[string]bool{}
		for _, p := range base.Params {
			baseParams[p.Name] = true
		}
		candParams := map[string]bool{}
		for _, p := range cand.Params {
			candParams[p.Name] = true
			if !baseParams[p.Name] {
				diff.AddedParams = append(diff.AddedParams, p.Name)
			}
		}
		for _, p := range base.Params {
			if !candParams[p.Name] {
				diff.RemovedParams = append(diff.RemovedParams, p.Name)
			}
		}

		baseOBO := base.API.Agentic != nil && base.API.Agentic.OBORequired
		candOBO := cand.API.Agentic != nil && cand.API.Agentic.OBORequired
		if baseOBO && !candOBO {
			diff.WeakenedOBO = true
			reasons = append(reasons, "OBO identity enforcement weakened")
			riskLevel = "HIGH"
			ruleHits = append(ruleHits, "R4")
			requiredRole = RolePlatformAdmin
		}
	}

	if (diff.SQLChanged || len(diff.RemovedFields) > 0) && len(ruleHits) == 0 {
		ruleHits = append(ruleHits, "R2")
	}
	if diff.IsWriteEndpoint {
		if riskLevel == "LOW" {
			riskLevel = "MEDIUM"
		}
		ruleHits = append(ruleHits, "R2")
		reasons = append(reasons, "Write capability modifies target data")
	}

	// Overlay explicit rules from active ADR-0031 approval-policy.yaml only when matching rule triggers.
	if pol := s.Policy(); pol != nil {
		for _, r := range pol.Rules {
			if len(r.Environments) > 0 && !containsString(r.Environments, env) {
				continue
			}
			if !containsString(ruleHits, r.ID) {
				continue
			}
			if r.Outcome == "Approval" {
				if r.RequiredRole != "" && roleRank(r.RequiredRole) > roleRank(requiredRole) {
					requiredRole = r.RequiredRole
				}
			}
		}
	}

	return CandidateRiskBundle{
		RiskLevel:    riskLevel,
		RequiredRole: requiredRole,
		RuleHits:     dedupeStrings(ruleHits),
		Reasons:      reasons,
		Diff:         diff,
	}
}

func (s *Service) runAcceptance(ctx context.Context, env string, capIR *contract.CapabilityIR, cases []AcceptanceCase) AcceptanceReport {
	rep := AcceptanceReport{
		ExecutedAt: time.Now().UTC(),
		Passed:     true,
		Cases:      make([]AcceptanceCaseResult, 0, len(cases)),
	}

	s.policyMu.RLock()
	runner := s.runner
	s.policyMu.RUnlock()

	if runner == nil {
		rep.Passed = false
		for _, c := range cases {
			rep.Cases = append(rep.Cases, AcceptanceCaseResult{
				Name:   c.Name,
				Passed: false,
				Error:  "acceptance channel runner is not configured",
			})
		}
		return rep
	}

	for _, c := range cases {
		var oboUser *store.AccountRecord
		if c.OBOUserID != "" {
			u, _ := s.store.GetAccount(ctx, c.OBOUserID)
			oboUser = u
		}
		dryRun := c.DryRun
		if capIR.Kind == contract.KindSQLWrite {
			dryRun = true
		}

		status, httpPayload, httpErr := runner.InvokeHTTP(ctx, env, capIR, c.Params, c.Fields, oboUser, dryRun)
		httpOK := httpErr == nil && status >= 200 && status < 300
		casePassHTTP, msgHTTP := evaluatePayloadAssertions(c, httpOK, httpPayload)
		if httpErr != nil {
			casePassHTTP = false
			msgHTTP = httpErr.Error()
		}

		mcpIsErr, mcpPayload, mcpErr := runner.InvokeMCP(ctx, env, capIR, c.Params, c.Fields, oboUser, dryRun)
		mcpOK := mcpErr == nil && !mcpIsErr
		casePassMCP, msgMCP := evaluatePayloadAssertions(c, mcpOK, mcpPayload)
		if mcpErr != nil {
			casePassMCP = false
			msgMCP = mcpErr.Error()
		}

		passed := casePassHTTP && casePassMCP
		if !passed {
			rep.Passed = false
		}
		errParts := []string{}
		if !casePassHTTP && msgHTTP != "" {
			errParts = append(errParts, "http: "+msgHTTP)
		}
		if !casePassMCP && msgMCP != "" {
			errParts = append(errParts, "mcp: "+msgMCP)
		}

		rep.Cases = append(rep.Cases, AcceptanceCaseResult{
			Name:       c.Name,
			Passed:     passed,
			HTTPStatus: status,
			HTTPOK:     httpOK,
			MCPOK:      mcpOK,
			Error:      strings.Join(errParts, "; "),
		})
	}
	return rep
}

func permRank(p contract.FieldPermission) int {
	switch p {
	case contract.FieldDenied:
		return 0
	case contract.FieldMasked:
		return 1
	case contract.FieldAllowed:
		return 2
	default:
		return 2
	}
}

func roleRank(role string) int {
	switch strings.ToLower(strings.TrimSpace(role)) {
	case RolePlatformAdmin, RoleAdmin:
		return 3
	case RoleAPIAdmin:
		return 2
	case RoleReviewer:
		return 1
	default:
		return 0
	}
}

func containsString(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}

func dedupeStrings(in []string) []string {
	seen := make(map[string]bool, len(in))
	var out []string
	for _, s := range in {
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

func (s *Service) appendAudit(ctx context.Context, actorID, action, resType, resID, summary string, meta map[string]any) {
	metaBytes := []byte("{}")
	if len(meta) > 0 {
		if b, err := json.Marshal(meta); err == nil {
			metaBytes = b
		}
	}
	_, _ = s.store.AppendAudit(ctx, audit.Event{
		ActorID:      actorID,
		Action:       action,
		ResourceType: resType,
		ResourceID:   resID,
		Summary:      summary,
		MetadataJSON: string(metaBytes),
	})
}

func newRandomID(prefix string) string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return prefix + hex.EncodeToString(b)
}
