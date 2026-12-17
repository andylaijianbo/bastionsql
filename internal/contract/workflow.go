package contract

import (
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
)

type WorkflowConfig struct {
	Steps    []WorkflowStep    `json:"steps"`
	RowsFrom string            `json:"rowsFrom,omitempty"`
	Output   map[string]string `json:"output"`
}
type WorkflowStep struct {
	ID      string            `json:"id"`
	APIID   string            `json:"apiId"`
	Params  map[string]string `json:"params,omitempty"`
	When    *StepCondition    `json:"when,omitempty"`
	OnError string            `json:"onError,omitempty"`
}
type StepCondition struct {
	Ref    string          `json:"ref"`
	Equals json.RawMessage `json:"equals"`
}

var stepName = regexp.MustCompile("^[A-Za-z][A-Za-z0-9_]{0,63}$")

// A workflow's output mapping is an explicit projection even when a client
// omits field annotations. Keep field order stable across catalog rebuilds.
func workflowOutputFields(w *WorkflowConfig) []FieldDef {
	fields := make([]FieldDef, 0, len(w.Output))
	for _, name := range slices.Sorted(maps.Keys(w.Output)) {
		fields = append(fields, FieldDef{Name: name, Permission: FieldAllowed, Type: "JSON"})
	}
	return fields
}

func cloneWorkflow(w *WorkflowConfig) *WorkflowConfig {
	if w == nil {
		return nil
	}
	out := *w
	out.Output = maps.Clone(w.Output)
	out.Steps = slices.Clone(w.Steps)
	for i, s := range w.Steps {
		out.Steps[i].Params = maps.Clone(s.Params)
		if s.When != nil {
			cond := *s.When
			cond.Equals = slices.Clone(cond.Equals)
			out.Steps[i].When = &cond
		}
	}
	return &out
}

func validateWorkflow(id string, d APIDefinition) error {
	w := d.API.Workflow
	if w == nil || len(w.Steps) == 0 || len(w.Steps) > 16 || len(w.Output) == 0 || len(w.Output) > 128 {
		return fmt.Errorf("workflow requires 1–16 steps and 1–128 output fields")
	}
	if (d.API.Cache != nil && d.API.Cache.Enabled) || (d.API.Agentic != nil && d.API.Agentic.RowScope != nil) || d.API.DataSource != "" || d.SQL != "" || d.API.Upstream != nil || d.API.Pagination != nil {
		return fmt.Errorf("a workflow uses each child API's datasource, row scope, pagination and cache")
	}
	params := map[string]bool{}
	for _, p := range d.Params {
		params[p.Name] = true
	}
	steps := map[string]bool{}
	valid := func(expr string, output bool) bool {
		if value, ok := strings.CutPrefix(expr, "const:"); ok {
			return json.Valid([]byte(value))
		}
		group, path, _ := strings.Cut(expr, ".")
		switch group {
		case "input":
			return params[path]
		case "row":
			return output && w.RowsFrom != "" && path != ""
		case "steps":
			step, field, ok := strings.Cut(path, ".")
			return ok && steps[step] && field != ""
		}
		return false
	}
	for _, s := range w.Steps {
		if !stepName.MatchString(s.ID) || steps[s.ID] || strings.TrimSpace(s.APIID) == "" || s.APIID == id {
			return fmt.Errorf("invalid, duplicate or recursive workflow step %q", s.ID)
		}
		if s.OnError != "" && s.OnError != "stop" && s.OnError != "continue" {
			return fmt.Errorf("invalid onError for %q", s.ID)
		}
		if s.When != nil && (!valid(s.When.Ref, false) || !json.Valid(s.When.Equals)) {
			return fmt.Errorf("invalid condition in step %q", s.ID)
		}
		for name, v := range s.Params {
			if name == "" || !valid(v, false) {
				return fmt.Errorf("invalid parameter %q in step %q: %s", name, s.ID, v)
			}
		}
		steps[s.ID] = true
	}
	if w.RowsFrom != "" && !steps[w.RowsFrom] {
		return fmt.Errorf("unknown rowsFrom step %q", w.RowsFrom)
	}
	for k, v := range w.Output {
		if strings.TrimSpace(k) == "" || !valid(v, true) {
			return fmt.Errorf("invalid output mapping %q: %q", k, v)
		}
	}
	return nil
}
