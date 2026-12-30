package contract

import (
	"encoding/json"
	"strings"
)

// WorkflowRefKind is the source a workflow reference reads from.
type WorkflowRefKind int

const (
	// The zero Kind marks an invalid reference.
	_ WorkflowRefKind = iota
	// RefConst is "const:<json>", a literal JSON value.
	RefConst
	// RefInput is "input.<param>", a workflow request parameter.
	RefInput
	// RefRow is "row.<field>", a field of the current RowsFrom row (outputs only).
	RefRow
	// RefStep is "steps.<step>.<field>", a field of a step's first row.
	RefStep
)

// WorkflowRef is a parsed workflow value reference. Validation, execution and
// impact analysis all read references through ParseWorkflowRef.
type WorkflowRef struct {
	Kind  WorkflowRefKind
	Const json.RawMessage // RefConst
	Step  string          // RefStep
	Field string          // input parameter name, row field or step field
}

// ParseWorkflowRef parses a reference. It returns the zero Kind for an
// unknown source, a missing name or a constant that is not valid JSON.
func ParseWorkflowRef(expr string) WorkflowRef {
	if text, ok := strings.CutPrefix(expr, "const:"); ok {
		if !json.Valid([]byte(text)) {
			return WorkflowRef{}
		}
		return WorkflowRef{Kind: RefConst, Const: json.RawMessage(text)}
	}
	group, path, _ := strings.Cut(expr, ".")
	switch group {
	case "input":
		if path != "" {
			return WorkflowRef{Kind: RefInput, Field: path}
		}
	case "row":
		if path != "" {
			return WorkflowRef{Kind: RefRow, Field: path}
		}
	case "steps":
		if step, field, ok := strings.Cut(path, "."); ok && step != "" && field != "" {
			return WorkflowRef{Kind: RefStep, Step: step, Field: field}
		}
	}
	return WorkflowRef{}
}

// Refs returns every reference the workflow reads: outputs, step parameters
// and step conditions.
func (w *WorkflowConfig) Refs() []WorkflowRef {
	var out []WorkflowRef
	for _, expr := range w.Output {
		out = append(out, ParseWorkflowRef(expr))
	}
	for _, step := range w.Steps {
		for _, expr := range step.Params {
			out = append(out, ParseWorkflowRef(expr))
		}
		if step.When != nil {
			out = append(out, ParseWorkflowRef(step.When.Ref))
		}
	}
	return out
}
