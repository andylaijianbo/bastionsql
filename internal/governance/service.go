package governance

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

const (
	ViaHTTP      = "http"
	ViaMCPAuthor = "mcp_author"
)

type Options struct {
	InvocationRetentionDays int
	AllowSelfApproval       bool
	EditLockTTL             time.Duration
	// Analyzer parses released SQL for lineage. The app passes its shared,
	// warmed analyzer; nil builds a small private one.
	Analyzer *sqlast.Analyzer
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

type PromotionSource struct {
	Environment      string `json:"environment"`
	ReleaseNo        int    `json:"releaseNo"`
	DefinitionHash   string `json:"definitionHash"`
	DataSource       string `json:"dataSource,omitempty"`
	TargetDataSource string `json:"targetDataSource,omitempty"`
}

type CandidateRiskBundle struct {
	AffectedWorkflows []WorkflowImpact  `json:"affectedWorkflows,omitempty"`
	BatchID           string            `json:"batchId,omitempty"`
	Source            *PromotionSource  `json:"source,omitempty"`
	RiskLevel         string            `json:"riskLevel"`
	RequiredRole      string            `json:"requiredRole,omitempty"`
	RequiredCount     int               `json:"requiredCount,omitempty"`
	RuleHits          []string          `json:"ruleHits,omitempty"`
	Reasons           []RiskReason      `json:"reasons,omitempty"`
	Diff              ImpactDiff        `json:"diff"`
	Acceptance        *AcceptanceReport `json:"acceptance,omitempty"`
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
	retentionDays     int
	store             store.Store
	policyMu          sync.RWMutex
	policy            *policy.Policy
	runner            AcceptanceChannelRunner
	allowSelfApproval bool
	editLockTTL       time.Duration
	analyzer          *sqlast.Analyzer
	roleMu            sync.RWMutex
	roleCache         map[string]map[string]bool
	roleSeq           uint64
	roleExpNano       int64
	anomalyMu         sync.Mutex
	anomalySeen       map[string]bool
}

func NewService(st store.Store, pol *policy.Policy, opts Options) *Service {
	ttl := opts.EditLockTTL
	if ttl <= 0 {
		ttl = store.DefaultEditLockTTL
	}
	analyzer := opts.Analyzer
	if analyzer == nil {
		analyzer, _ = sqlast.NewAnalyzer(256, 2) // NewAnalyzer never fails.
	}
	return &Service{retentionDays: opts.InvocationRetentionDays, store: st, policy: pol, allowSelfApproval: opts.AllowSelfApproval, editLockTTL: ttl, analyzer: analyzer}
}

// AllowSelfApproval reports whether separation-of-duties checks are relaxed.
// Candidate review, access requests and write-ticket approval all follow it.
func (s *Service) AllowSelfApproval() bool {
	return s != nil && s.allowSelfApproval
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
	seq := s.store.RoleMutationSeq()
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
	case rbac.PermAPIApprove, rbac.PermAPIActivate, rbac.PermIAMManage, rbac.PermDatasourceManage, rbac.PermConsumerManage, rbac.PermComponentManage, rbac.PermAccessRequest:
		return true
	default:
		return false
	}
}

func (s *Service) EffectivePermissions(ctx context.Context, acc *store.AccountRecord) []string {
	if !acc.IsActive() {
		return nil
	}
	rm := s.rolePermissions(ctx)
	isHuman := strings.EqualFold(acc.Kind, store.KindHuman)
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
	if !acc.IsActive() {
		return false
	}
	if isHumanOnlyPerm(perm) && !strings.EqualFold(acc.Kind, store.KindHuman) {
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

// requireAny returns a BASTION_FORBIDDEN error unless the actor holds at
// least one of perms. Governance entry points use it so permission failures
// read the same whichever operation raised them.
func (s *Service) requireAny(ctx context.Context, acc *store.AccountRecord, perms ...string) error {
	for _, p := range perms {
		if s.HasPermission(ctx, acc, p) {
			return nil
		}
	}
	if len(perms) == 1 {
		return berr.New(berr.CodeForbidden, perms[0]+" permission required", map[string]any{"required": perms})
	}
	return berr.New(berr.CodeForbidden, "One of "+strings.Join(perms, ", ")+" permissions required", map[string]any{"required": perms})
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

func requireHumanLifecycle(via, action string, ok bool, roleMsg string) error {
	if via == ViaMCPAuthor {
		return berr.New(berr.CodeForbidden, fmt.Sprintf("AI authoring tools (/mcp-author) cannot %s releases", action))
	}
	if !ok {
		return berr.New(berr.CodeForbidden, roleMsg)
	}
	return nil
}
