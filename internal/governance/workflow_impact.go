package governance

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/store"
)

type WorkflowDependency struct {
	StepID         string `json:"stepId"`
	APIID          string `json:"apiId"`
	ReleaseNo      int    `json:"releaseNo"`
	DefinitionHash string `json:"definitionHash"`
}

type WorkflowImpact struct {
	APIID          string                  `json:"apiId"`
	ReleaseNo      int                     `json:"releaseNo"`
	DefinitionHash string                  `json:"definitionHash"`
	Changes        []WorkflowMappingChange `json:"changes"`
	CaseSource     string                  `json:"caseSource"`
	Acceptance     AcceptanceReport        `json:"acceptance"`
}

type WorkflowMappingChange struct {
	StepID  string `json:"stepId"`
	Code    string `json:"code"`
	Subject string `json:"subject"`
}

// Resolve once so both channels and all cases exercise the recorded versions,
// even if another release becomes active during the check.
func (s *Service) pinWorkflowDependencies(ctx context.Context, w *contract.WorkflowConfig, env string) (context.Context, []WorkflowDependency, error) {
	var deps []WorkflowDependency
	for _, step := range w.Steps {
		r := store.AcceptanceRelease(ctx, step.APIID, env)
		if r == nil {
			var err error
			r, err = s.store.GetActiveRelease(ctx, step.APIID, env)
			if err != nil {
				return ctx, deps, err
			}
			if r == nil {
				return ctx, deps, fmt.Errorf("step %q requires %s in %s", step.ID, step.APIID, env)
			}
			ctx = store.WithAcceptanceRelease(ctx, r)
		}
		deps = append(deps, WorkflowDependency{StepID: step.ID, APIID: r.APIID, ReleaseNo: r.ReleaseNo, DefinitionHash: r.DefinitionHash})
	}
	return ctx, deps, nil
}

func releasedContract(r *store.ReleaseRecord) (*contract.CapabilityIR, error) {
	var def contract.APIDefinition
	if err := json.Unmarshal(r.DefinitionJSON, &def); err != nil {
		return nil, err
	}
	return contract.CompileCapabilityIR(r.APIID, def)
}

func (s *Service) checkAffectedWorkflows(ctx context.Context, c *store.CandidateRecord, ir *contract.CapabilityIR) ([]WorkflowImpact, error) {
	if c.BaseReleaseNo == 0 {
		return nil, nil
	}
	base, err := s.store.GetReleaseVersion(ctx, c.APIID, c.Environment, c.BaseReleaseNo)
	if err != nil {
		return nil, err
	}
	if base == nil {
		return nil, fmt.Errorf("missing base release %s v%d", c.APIID, c.BaseReleaseNo)
	}
	old, err := releasedContract(base)
	if err != nil {
		return nil, err
	}
	var diff ImpactReport
	diff.compare(old, ir)
	changes := slices.DeleteFunc(diff.Compatibility, func(ch ContractChange) bool {
		return ch.Code != "PARAMETER_NOW_REQUIRED" && ch.Code != "FIELD_REMOVED" && ch.Code != "FIELD_PROJECTION_CHANGED"
	})
	if len(changes) == 0 {
		return nil, nil
	}
	active, err := s.store.ListActiveReleases(ctx)
	if err != nil {
		return nil, err
	}
	ctx = store.WithAcceptanceReleases(ctx, []store.CandidateRecord{*c})
	var out []WorkflowImpact
	for _, r := range active {
		if r.Environment != c.Environment || r.APIID == c.APIID {
			continue
		}
		var def contract.APIDefinition
		if err := json.Unmarshal(r.DefinitionJSON, &def); err != nil {
			return nil, err
		}
		w := def.API.Workflow
		if w == nil {
			continue
		}
		affected := affectedMappings(w, c.APIID, changes)
		if len(affected) == 0 {
			continue
		}
		parent, err := contract.CompileCapabilityIR(r.APIID, def)
		if err != nil {
			return nil, err
		}
		cases, source, err := s.releasedAcceptanceCases(ctx, r)
		if err != nil {
			return nil, err
		}
		out = append(out, WorkflowImpact{APIID: r.APIID, ReleaseNo: r.ReleaseNo, DefinitionHash: r.DefinitionHash,
			Changes: affected, CaseSource: source, Acceptance: s.runAcceptance(ctx, r.Environment, parent, cases)})
	}
	return out, nil
}

func affectedMappings(w *contract.WorkflowConfig, child string, changes []ContractChange) []WorkflowMappingChange {
	refs := make(map[string]bool)
	for _, expr := range w.Output {
		refs[expr] = true
	}
	for _, step := range w.Steps {
		for _, expr := range step.Params {
			refs[expr] = true
		}
		if step.When != nil {
			refs[step.When.Ref] = true
		}
	}
	var out []WorkflowMappingChange
	for _, step := range w.Steps {
		if step.APIID != child {
			continue
		}
		for _, change := range changes {
			if change.Code == "PARAMETER_NOW_REQUIRED" {
				if _, supplied := step.Params[change.Subject]; supplied {
					continue
				}
			} else if !refs["steps."+step.ID+"."+change.Field] && !(w.RowsFrom == step.ID && refs["row."+change.Field]) {
				continue
			}
			out = append(out, WorkflowMappingChange{StepID: step.ID, Code: change.Code, Subject: change.Subject})
		}
	}
	return out
}

func (s *Service) releasedAcceptanceCases(ctx context.Context, r store.ReleaseRecord) ([]AcceptanceCase, string, error) {
	if r.CandidateID != "" {
		c, err := s.store.GetCandidate(ctx, r.CandidateID)
		if err != nil {
			return nil, "", err
		}
		if c != nil && c.DefinitionHash == r.DefinitionHash {
			cases, err := parseAcceptanceCases(c.AcceptanceCases)
			return cases, "candidate", err
		}
	}
	// Seeded and legacy releases may have no candidate snapshot.
	a, err := s.store.GetAPI(ctx, r.APIID)
	if err != nil {
		return nil, "", err
	}
	if a == nil {
		return nil, "", fmt.Errorf("missing workflow API %s", r.APIID)
	}
	cases, err := parseAcceptanceCases(a.AcceptanceCases)
	return cases, "api", err
}
