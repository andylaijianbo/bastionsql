package risk

import (
	"fmt"
	"sort"
	"strings"
)

// Outcome classifies risk evaluation severity.
type Outcome string

const (
	OutcomeBlock    Outcome = "Block"
	OutcomeApproval Outcome = "Approval"
	OutcomeWarning  Outcome = "Warning"
	OutcomePassed   Outcome = "Passed"
)

// Rule defines a built-in risk rule (R1..R6).
type Rule struct {
	ID           string  `json:"id"`
	Name         string  `json:"name"`
	Outcome      Outcome `json:"outcome"`
	ApproverRole string  `json:"approverRole,omitempty"`
}

// MatchedRule records a triggered risk rule and explanation.
type MatchedRule struct {
	Rule
	Message string `json:"message"`
}

// EvaluationResult aggregates all matched rules and required approver roles.
type EvaluationResult struct {
	Outcome       Outcome       `json:"outcome"`
	ApproverRoles []string      `json:"approverRoles"`
	MatchedRules  []MatchedRule `json:"matchedRules"`
}

type FieldLike struct {
	Name       string `json:"name"`
	Type       string `json:"type"`
	Sensitive  bool   `json:"sensitive"`
	Permission string `json:"permission"`
}

type ParamLike struct {
	Name     string `json:"name"`
	Type     string `json:"type"`
	Required bool   `json:"required"`
}

type LimitsLike struct {
	TimeoutMs int `json:"timeoutMs"`
	MaxRows   int `json:"maxRows"`
}

type APILike struct {
	Method     string     `json:"method"`
	Path       string     `json:"path"`
	DataSource string     `json:"dataSource"`
	Limits     LimitsLike `json:"limits"`
}

type AnalysisLike struct {
	IsReadOnly bool     `json:"isReadOnly"`
	Tables     []string `json:"tables"`
}

type CandidateLike struct {
	API      APILike      `json:"api"`
	Fields   []FieldLike  `json:"fields"`
	Params   []ParamLike  `json:"params"`
	Analysis AnalysisLike `json:"analysis"`
}

var BuiltinRules = map[string]Rule{
	"R1": {ID: "R1", Name: "Write statement", Outcome: OutcomeBlock},
	"R2": {ID: "R2", Name: "Sensitive exposure", Outcome: OutcomeApproval, ApproverRole: "reviewer"},
	"R3": {ID: "R3", Name: "Breaking contract", Outcome: OutcomeApproval, ApproverRole: "api-admin"},
	"R4": {ID: "R4", Name: "Data source change", Outcome: OutcomeApproval, ApproverRole: "platform-admin"},
	"R5": {ID: "R5", Name: "Elevated limits", Outcome: OutcomeApproval, ApproverRole: "platform-admin"},
	"R6": {ID: "R6", Name: "New tables", Outcome: OutcomeWarning},
}

// Evaluate applies R1..R6 to candidate relative to activeRelease and bindingCount.
func Evaluate(cand CandidateLike, active *CandidateLike, bindingCount int) EvaluationResult {
	var matched []MatchedRule

	// R1: Write or non-readonly SQL
	if !cand.Analysis.IsReadOnly {
		matched = append(matched, MatchedRule{
			Rule:    BuiltinRules["R1"],
			Message: "SQL contains write operations or data-modifying CTEs; activation is blocked.",
		})
	}

	// R2: Sensitive exposure (newly exposed sensitive field)
	activeSensitive := make(map[string]bool)
	if active != nil {
		for _, f := range active.Fields {
			if f.Sensitive && !strings.EqualFold(f.Permission, "Denied") {
				activeSensitive[f.Name] = true
			}
		}
	}
	for _, f := range cand.Fields {
		if f.Sensitive && !strings.EqualFold(f.Permission, "Denied") && !activeSensitive[f.Name] {
			matched = append(matched, MatchedRule{
				Rule:    BuiltinRules["R2"],
				Message: fmt.Sprintf("Field %q is sensitive and Allowed, which exposes new sensitive data.", f.Name),
			})
			break
		}
	}

	// R3: Breaking contract when active consumers/bindings exist
	if active != nil && bindingCount > 0 {
		if isBreakingContract(cand, *active) {
			matched = append(matched, MatchedRule{
				Rule:    BuiltinRules["R3"],
				Message: "Breaking contract change detected while active consumer bindings exist.",
			})
		}
	}

	// R4: Data source change
	if active != nil && active.API.DataSource != "" && cand.API.DataSource != "" && cand.API.DataSource != active.API.DataSource {
		matched = append(matched, MatchedRule{
			Rule:    BuiltinRules["R4"],
			Message: fmt.Sprintf("Data source changed from %q to %q.", active.API.DataSource, cand.API.DataSource),
		})
	}

	// R5: Elevated limits
	if active != nil {
		if (cand.API.Limits.MaxRows > 0 && active.API.Limits.MaxRows > 0 && cand.API.Limits.MaxRows > active.API.Limits.MaxRows) ||
			(cand.API.Limits.TimeoutMs > 0 && active.API.Limits.TimeoutMs > 0 && cand.API.Limits.TimeoutMs > active.API.Limits.TimeoutMs) {
			matched = append(matched, MatchedRule{
				Rule:    BuiltinRules["R5"],
				Message: "Execution limits (maxRows or timeoutMs) were raised above active release.",
			})
		}
	}

	// R6: New tables referenced
	if active != nil && len(cand.Analysis.Tables) > 0 {
		known := make(map[string]bool, len(active.Analysis.Tables))
		for _, tbl := range active.Analysis.Tables {
			known[strings.ToLower(tbl)] = true
		}
		for _, tbl := range cand.Analysis.Tables {
			if !known[strings.ToLower(tbl)] {
				matched = append(matched, MatchedRule{
					Rule:    BuiltinRules["R6"],
					Message: fmt.Sprintf("Candidate references new table %q.", tbl),
				})
				break
			}
		}
	}

	return summarize(matched)
}

func isBreakingContract(cand, active CandidateLike) bool {
	if !strings.EqualFold(cand.API.Method, active.API.Method) || cand.API.Path != active.API.Path {
		return true
	}
	candFields := make(map[string]FieldLike, len(cand.Fields))
	for _, f := range cand.Fields {
		candFields[f.Name] = f
	}
	for _, af := range active.Fields {
		if strings.EqualFold(af.Permission, "Denied") {
			continue
		}
		cf, ok := candFields[af.Name]
		if !ok || strings.EqualFold(cf.Permission, "Denied") || !strings.EqualFold(cf.Type, af.Type) {
			return true
		}
	}

	activeParams := make(map[string]ParamLike, len(active.Params))
	for _, p := range active.Params {
		activeParams[p.Name] = p
	}
	for _, cp := range cand.Params {
		ap, existed := activeParams[cp.Name]
		if !existed && cp.Required {
			return true
		}
		if existed && !strings.EqualFold(cp.Type, ap.Type) {
			return true
		}
	}
	return false
}

func summarize(matched []MatchedRule) EvaluationResult {
	res := EvaluationResult{
		Outcome:      OutcomePassed,
		MatchedRules: matched,
	}
	roleSet := make(map[string]bool)
	hasApproval := false
	hasWarning := false

	for _, m := range matched {
		switch m.Outcome {
		case OutcomeBlock:
			res.Outcome = OutcomeBlock
		case OutcomeApproval:
			hasApproval = true
			if m.ApproverRole != "" {
				roleSet[m.ApproverRole] = true
			}
		case OutcomeWarning:
			hasWarning = true
		}
	}
	if res.Outcome != OutcomeBlock {
		if hasApproval {
			res.Outcome = OutcomeApproval
		} else if hasWarning {
			res.Outcome = OutcomeWarning
		}
	}

	for role := range roleSet {
		res.ApproverRoles = append(res.ApproverRoles, role)
	}
	sort.Strings(res.ApproverRoles)
	return res
}
